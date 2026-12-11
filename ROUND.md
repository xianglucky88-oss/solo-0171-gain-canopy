# 整轮联合展示调度（Round Scheduler）

在 Gain Canopy 排序库中新增的整轮调度能力：一轮包含多个查询，同一内容身份可能出现在多个查询的候选榜中。模块把所有查询的榜位联合安排，保证**每个内容整轮最多展示一次**，并支持现场回执锁定、冲突拒绝、空位见证和轮末质量复核。

实现位于 `src/round/`，从 `src/index.js` 统一导出；折损与增益直接复用项目既有函数：

- 位置折损 `discount(rank, cutoff) = rank < cutoff ? 1 / Math.log2(rank + 2) : 0`（`src/objective/discount.js`），其中 `rank` 为从 0 开始的榜位，`cutoff` 为该查询的榜深 `depth`。
- 相关性增益 `relevanceGain(grade) = 2 ** grade - 1`（`src/objective/gain.js`），等级为 0..16 的整数。

## 1. 轮次登记输入

```js
{
  roundId: 'optional',
  queries: [
    {
      id: 'q1',              // 查询标识，轮内唯一，非空字符串
      depth: 2,               // 榜深：榜位 0..depth-1，整数 1..512
      candidates: [           // 该查询的原始候选顺序，1..512 个
        {
          contentId: 'C1',    // 跨查询可比的内容身份（必填，查询内唯一）
          score: 0.9,         // 已确定的模型得分（有限数，可为负）
          grade: 3,           // 可选相关性等级 0..16；要么全部候选都有，要么都没有
          candidateId: 'q1-0' // 可选的查询内候选标识，缺省生成 `q1:0`
        }
      ]
    }
  ]
}
```

为便于对接上游，归一化器接受少量别名：查询 `id/queryId/query_id/qid/query`、榜深 `depth/cutoff/limit/topK/top_k/size`、候选数组 `candidates/items/list/docs`、内容身份 `contentId/content_id/contentKey/content/itemId/item_id/key/id`、分数 `score/modelScore/model_score/modelWeight/weight`、等级 `grade/relevance/rel/label/rating`、回执查询 `queryId/query/query_id/qid`、榜位 `position/pos/rank/index`、内容 `contentId/content/contentKey/itemId/item_id/key`。榜位统一为**从 0 开始**。

非法登记（空查询、重复查询、非法榜深、缺失/重复内容身份、非有限分数、越界或部分缺失等级等）抛出 `RangeError`，与项目其余模块的校验风格一致。

## 2. 联合安排目标

设榜位集合为 `S = {(q, p) | 0 ≤ p < depth_q}`，内容集合为所有查询候选中出现过的 `contentId`。榜位 `(q, p)` 只能安排 `q` 自己登记过的候选内容；同一 `contentId` 在整轮至多占用一个榜位。

对每个可行安排按字典序优化：

1. **填尽可能多的位置**：最大基数的榜位–内容匹配（先求最大匹配数 `K`）。
2. **模型得分折损总和最大**：在恰好填满 `K` 个位置的安排中，最大化
   `Σ score(candidate) × discount(p, depth_q)`。负分候选也参与——填充优先于分数。
3. **等价安排的稳定选择**：按规范榜位顺序（查询登记顺序、再榜位升序）逐位比较；每个榜位的选项按该查询内候选原始顺序排列，**空位排在所有候选之后**。逐位取第一个仍能扩展到全局最优（填充数与总分）的选项，得到唯一的字典序最优安排。

核心算法为二分图最大匹配（Kuhn）+ 最小费用最大流（Dijkstra + 势能，处理负费用），字典序 tie-break 用带最优性预言的逐位锁定实现。

输出的 `plan` 关键字段：

```js
{
  status: 'complete' | 'vacancy',
  totalPositions, filledCount, emptyCount,
  lockedCount, openPositionCount, remainingFilled,
  scoreTotal,                 // 全部已填位置（含锁定）的折损得分和，按规范顺序求和
  witness,                    // 见第 4 节；无空缺时为 null
  slots: [                    // 每个登记榜位一条，规范顺序
    { key: 'q1#0', queryId, queryIndex, position, depth, discount,
      state: 'filled' | 'empty', locked: boolean,
      receipt: null | { queryId, position, contentId, receiptId },
      assignment: null | { contentId, candidateId, candidateIndex, score, grade, weight } }
  ],
  queries: [{ id, depth, positions: [ /* 该查询的 slots 子集 */ }],
  quality: { /* 见第 5 节 */ }
}
```

## 3. 现场回执与分批处理

回执形如 `{ queryId, position, contentId, receiptId? }`，表示某现场在指定查询榜位展示了指定内容。

- **相同回执重发只计一次**：以 `(queryId, position, contentId)` 规范元组去重，组内重复与跨组重发均幂等；重发在结果中计入 `resent`。
- **回执组整体原子合法才生效**：校验通过后锁定组内全部已展示榜位（`locked: true`），其内容从其余位置的可用内容集合中永久移除，然后对剩余榜位重新求第 2 节的最优安排。锁定不要求回执与优化器原先的选择一致——回执是已发生的现场事实。
- **任一冲突则整组拒绝**，返回 `{ ok: false, conflicts, plan }`，其中 `plan` 是上一次有效安排（状态不变，组内合法回执也不部分提交）。冲突结构为 `{ code, message, queryId, position, contentId, scope?, ... }`，代码：
  - `unknown_query`：查询未登记；
  - `invalid_position`：榜位非整数或超出该查询榜深；
  - `unknown_candidate`：内容不是该查询登记的候选（引用不可用候选）；
  - `position_conflict`：同一榜位报不同内容，`scope: 'locked'`（与既有锁定展示冲突）或 `'batch'`（同组内冲突）；
  - `duplicate_content`：同一内容被报到不同榜位，`scope: 'locked' | 'batch'`（违反整轮唯一）；
  - `invalid_receipt` / `invalid_batch`：回执或批次形状无法解析。

批次入参支持回执数组、`{ receipts: [...] }`（也接受 `group/batch/items` 包装）或单个回执对象。

### 分批不变性

会话状态 = 累计的**合法回执元组集合**；重排是纯函数。因此对同一份候选与同一个有效回执集合，无论怎样切分批、怎样调整批次顺序，最终的剩余安排、空位见证与最终质量逐字段一致（测试 `test/round.test.js` 中以多种切分和随机数据核对）。

## 4. 空位见证（Hall 最小见证）

锁定后若剩余榜位无法全部填满（残余图最大匹配数 < 开放榜位数），`plan.witness` 给出：

```js
{
  positionCount: w,            // 见证组榜位数（最小）
  contentCount: k,             // 这些榜位仍可使用的不同内容数 |N(W)|
  positions: [{ key, queryId, queryIndex, position }, ...], // 规范顺序
  contents: ['C2', ...]        // 这些位置仍可使用的全部内容身份（规范内容顺序）
}
```

见证组 `W` 满足 `|N(W)| < |W|`（确实缺少足够的不同内容）。算法按组大小从小到大、组内索引按 `(查询顺序, 榜位)` 字典序枚举第一个满足 Hall 亏缺的子集，因此：

- `positionCount` 是所有亏缺组中**最少**的；
- 同大小并列时取规范顺序下的**第一组**；
- `contents` 是该组在锁定之后残余图上的完整邻域（已被回执锁定消费的内容不在其中）。

例：`q1` 深 2 候选 `[A,B]`、`q2` 深 1 候选 `[A]`；若回执锁定 `q1#0=A`，则开放榜位 `q1#1` 可用 `B`，而 `q2#0` 的唯一候选 `A` 已被消费，见证为 `W=[q2#0]`、`contents=[]`、`positionCount=1`。

## 5. 轮末质量复核

`plan.quality` 与 `session.getQuality()` 按项目既有增益/折损复核实际合规榜单：

- 分子 `numerator`：最终安排（含锁定位置）中每个已填榜位的 `relevanceGain(grade) × discount(position, depth)` 之和；空位贡献 0。
- 分母 `denominator`：**以该轮登记的原始候选、各查询榜深和全轮内容唯一限制**，在同一联合匹配图上求**最大相关性收益**。分母不叠加任何回执锁定、不按已发生展示收缩；它是任意基数下的最大权匹配（增益非负，但强制最大基数可能用两个轻量放置替换一个重量放置，故按费用流的各流量层取最优）。
- 指标 `value = denominator > 0 ? numerator / denominator : null`。分母为 0（例如全部等级为 0）时沿用项目“无有效指标”语义返回 `null` 与 `reason: 'zero_denominator'`，绝不把无指标当成实测 0 分。
- 未提供等级时返回 `value: null, reason: 'missing_relevance_labels'`。
- `byQuery` 给出每个查询的实际增益 `actualGain` 与不考虑跨查询唯一的项目本地理想 DCG `idealGain`（`idealDcg(grades, depth)`），仅供对照；轮次权威分母是上述联合唯一最优。

## 6. API

```js
import {
  createRoundSession,   // (registration) => session
  planRound,            // (registration) => plan（无回执的初始最优安排）
  runRoundBatches,      // (registration, batches[]) => { ok, batchResults, acceptedReceipts, plan, quality }
  normalizeRound,       // 归一化/校验登记，返回内部规范结构
  findVacancyWitness,   // (residual) => witness | null（低层）
  evaluateRoundQuality, // (round, plan) => quality（低层）
} from './src/index.js';

const session = createRoundSession(registration);
session.submit([{ queryId: 'q1', position: 0, contentId: 'A' }]);
session.getPlan();          // 当前有效安排（含 quality、witness）
session.getQuality();       // = session.getPlan().quality
session.acceptedReceipts(); // 累计合法回执（去重后）
session.lockCount();
```

一次性多批处理 `runRoundBatches(registration, batches)` 会在全新会话上依次提交，返回每批结果与最终 `plan`。

命令行：

```bash
npm run demo:round                 # 内置可手算场景的断言演示，每行一条 JSON
node examples/round-cli.js input.json   # 读文件；无参数则读 stdin
npm test                           # node --test，13 个测试覆盖手算值/ tie-break /
                                   # 冲突原子性 / 见证最小性 / 随机暴力预言 / 分批不变性
npm run build                      # 语法与入口导入校验
```

CLI 输入为轮次登记时输出 `{ ok: true, plan }`；为 `{ round, batches }` 或 `{ round, receipts }` 时输出每批 `{ ok, conflicts, committed, resent, acceptedCount }` 与最终 `plan`，可直接用于核对不同分批方式的同一结果。
