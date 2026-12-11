# 分布式双模型上线评审（Review）

在 Gain Canopy 既有排序树、NDCG 口径与稳定排序之上，新增 `src/review/` 子系统，
支撑上线评审中**两套已训练排序树同时试跑**的场景：

- 单条候选的不同特征由不同站垂直持有，汇总端在**看不到原始特征行**的前提下
  收到同一批候选的双模型分数与同一榜深（cutoff）榜单；
- 影响模型结果的特征尚未回传时，候选/查询保持**待定**；站方确认特征为空后，
  汇总端才按模型训练时保存的缺失方向（`missingLeft`）继续路由；
- 部分候选只有二值标签且可能缺失；覆盖范围可重叠的**计数回单**共同约束同一份
  补标；引擎枚举全部合法补全，按既有 NDCG 口径给出整批新旧差（新模型 − 旧模型）
  的**可达范围**；两套榜单始终使用同一份补全；
- 补全后理想增益为零的查询沿用既有跳过语义（`NDCG=null`，不进均值）；
  若某合法补全下整批都没有有效指标，单列 `invalid` 见证，它既不能支持达标也不能
  支持不达标；
- 调用方给出门槛 `threshold` 时，`Δ >= threshold` 即达标；只有**全部合法补全
  同属 pass / fail 一类**才定案，否则未决，并给出可核对的相反判定见证（或无有效
  指标见证）以及“单独查哪一项标签/计数、回报什么值可能定案”的探针；
- 回单入库区分 `accepted / duplicate / rejected / conflict`；冲突回单记录冲突
  来源与最小矛盾核，冲突回单被隔离，有效证据保留最近的一致结果；
- 计数约束超图的连通分量（或调用方声明的分组）是可独立发布的评审组：组内特征与
  计数回单齐备、且没有跨组计数约束时即可发布；分组结果与同证据集中处理逐项一致，
  发布物带 SHA-256 指纹，重放同证据指纹不变。

运行：

```bash
npm run build                 # 入口语法 + 依赖图加载
npm run demo -- review        # 端到端脚本场景（含全部断言，输出一行 JSON）
npm test                      # node:test 套件（15 个用例）
```

## 数据流

```
站 A 持有 sigA  ── feature 回单（每分裂节点 left/right 判定或 missing 确认）──┐
站 B 持有 sigB  ── feature 回单 ──────────────────────────────────────────────┤
站 C 持有 flat  ── feature 回单 ─────────────────────────────────────────────┤
标注站          ── label 回单（候选二值标签）──────────────────────────────────┤
计数站          ── count 回单（覆盖集合 + count，覆盖可重叠）──────────────────┘
                                                                              ▼
                                              ReviewSession（汇总端归约器）
              标准化/校验 → 冲突检测（可满足性 + 最小矛盾核）→ 有效证据版本
                                                                              ▼
   回单驱动符号路由（复用树结构与 missingLeft，算术顺序同 ensembleScore）
        → 逐候选双模型精确分数 / 待定区间 → rankedIndices 稳定成榜（同分按原次序）
                                                                              ▼
   约束求解（一元标签 + 基数计数，传播剪枝 + 全枚举）→ 每个合法补全
        → 既有 dcg/idealDcg 口径计算双榜 NDCG 与整批 Δ（同补全、同 cutoff）
                                                                              ▼
   可达范围 / 分类计数 / 极值与相反见证 / invalid 见证 / 单项定案探针
        → 门槛裁决（全同类才定案）→ 分组推导与独立发布（指纹）
```

隐私边界：特征回单载荷中**没有任何原始数值**，只有节点键
（`${model}:${round}:${path}`）与 `left/right` 判定或 `missing` 状态。
一次判定位只泄露 `v <= t` 或 `v > t`，同一特征的多条判定只把取值夹在半开区间
`(lo, hi]` 内，连续特征不可能被唯一还原；测试用例验证了区间内不同原始值产生
完全相同的回单（不可区分性）。

## 核心 API（从 `src/index.js` 导出）

```js
import {
  ReviewSession,            // 有状态归约器（推荐入口）
  runReview,                // 一次性 { session, report }
  evaluateReview,           // 纯函数评估 (request, evidenceOrReceipts, options)
  deriveGroups,             // 计数超图分量 / 声明分组 + 可发布性
  issueStationReceipts,     // 站方：用原始列签发特征回单
  auditFeaturePrivacy,      // 回单隐私审计 + 可行区间
  verifyRoutingConsistency,  // 回单路径 vs 完整特征行集中求分
  centralCompletionComparison, // 用确定补全走既有 evaluateScores 对账
  candidateKey,
} from './src/index.js';
```

### 请求 `ReviewRequest`

```js
{
  requestId: 'batch-001',
  models: { new: modelNew, old: modelOld }, // trainRanking 产物；schema 必须同名同序
  cutoff: 3,                               // 双榜共同榜深，1..512
  threshold: 0.1,                          // 可选；整批 Δ 的达标门槛（>= 判 pass）
  queries: [
    { id: 'q0', items: [
      { id: 'c0', label: 0 },              // label 可选：请求内已合格的二值标签
      { id: 'c1' },                        // 缺省即待补变量
    ] },
  ],
  stations: [ { id: 'A', features: ['sigA'] } ], // 可选；特征列持有 partition
  countRequests: [                          // 可选：尚未应答的计数查询槽（探针用）
    { id: 'K4', source: 'cnt-B', coverage: [{ queryId: 'q3', candidateId: 'c1' }, ...] },
  ],
  groups: [ { id: 'g1', queryIds: ['q0','q1'] } ], // 可选：声明发布分组
  receipts: [ /* 可选：初始回单，构造会话时自动入库 */ ],
}
```

### 回单

```js
// 特征回单（issueStationReceipts 为每个 候选×站 生成一张）
{ type:'feature', receiptId, source, queryId, candidateId,
  features: { [featureName]:
    { state:'missing' }                                   // 确认空值 -> 用 missingLeft
    | { state:'routed', verdicts: { 'new:0:root':'left', ... } } } }

// 合格补标回单（一元约束 x = 0|1）
{ type:'label', receiptId, source, queryId, candidateId, label: 0|1 }

// 计数回单（基数约束；coverage 可跨查询、可与其他回单重叠）
{ type:'count', receiptId, source, count:k,
  coverage:[{queryId,candidateId}, ...],
  requestId?: 'K4',        // 应答某个 countRequests 槽
  supersedes?: 'old-id' }  // 显式更正/替换旧回单
```

### 会话用法

```js
const session = new ReviewSession(request);
const { outcomes, transition } = session.ingestBatch(receipts);
// transition.transition:
//   'newly-finalized' | 'still-undecided' | 'maintained' | 'conclusion-changed'
const report = session.evaluate();          // 全量报告
const groups = session.groups();            // 分组 + publishable/blockers
const pub = session.publishGroup('group-1'); // 可发布时返回带指纹的发布物
```

单张回单也可用 `session.ingest(receipt)`，返回
`{ status:'accepted'|'duplicate'|'rejected'|'conflict', ... }`。

### 报告关键字段

- `stage`: `features-pending`（仍有查询双榜未定）或 `rankings-determined`；
- `featureStatus[].candidates[].new/old`: `{status:'determined',score}` 或
  `{status:'pending',range:{min,max},unresolved:[...]}`；
- `rankings[qid]`: `{ scores, orderIds, topK, ranking }`（仅确定查询）；
- `labels` / `requestLabels`: 证据集中的合格补标（含来源与 receiptId）；
- `analysis`: `{ completionCount, validCompletionCount, invalidCompletionCount,
  deltaMin, deltaMax, perQueryRange, classCounts:{pass,fail,invalid},
  witnesses:{min,max,pass,fail,invalid} }`；
- `decision`: 门槛裁决；未决时含 `witnesses.oppositeDecision` 与
  `witnesses.noValidMetric`；
- `probes`: `{ labelProbes, countProbes, decisive }`，每项给出可直接提交的
  `receipt` 模板、`returnValue`、`wouldFinalize` 与收窄后的 Δ 区间；
- `advice`: 给评审方的中文行动说明；
- `pendingFeatureRequests`: 仍需哪些站的哪些节点判定/缺失确认。

## 定案规则的形式化

对当前有效证据的每个合法补全 `c`：

1. 每个查询用补全后的二值等级计算 `ideal_q(c)=idealDcg(grades,K)`；
2. `ideal_q=0` 的查询按既有语义跳过（两模型的 `NDCG` 均为 null，不计入均值）；
3. 其余查询 `Δ_q(c)=DCG_new/ideal − DCG_old/ideal`，两榜使用同一 `c` 与同一 `K`；
4. 批次差 `Δ(c)=mean_{q 有效} Δ_q(c)`（与 `compareRankers` 的
   `meanChange = mean(NDCG_new) − mean(NDCG_old)` 同口径）；
5. 若没有任何有效查询，`c` 归类 `invalid`；
6. 有门槛 `T` 时：`Δ(c) >= T` 为 `pass`，否则 `fail`。

裁决：

- 无门槛：交付 `[min_c Δ(c), max_c Δ(c)]` 与见证，不做达标判定；
- 有门槛且所有补全同为 `pass` → `final pass`；同为 `fail` → `final fail`；
- 其余（pass/fail 并存，或存在 invalid 补全）→ `undecided`，并附见证与探针。

因此“完整补标仍可能没有有效指标”的可能性永远不会被当作零分，也不会被静默
并入达标/不达标。

## 冲突与分组策略

- 回单先做结构校验（实体存在、二值、计数范围、覆盖去重、节点判定合法）；
- 入库前在副本上合并并做可满足性检查（标签/计数约束）与特征判定一致性检查；
- 矛盾时新回单进入 `conflicts` 台账，记录 `incoming` 来源、最小不可满足核中
  既有回单的 `source/receiptId`、涉及查询与 `retainedVersion`；有效证据不变，
  即“保留最近的有效结果”；
- `supersedes` 提供显式更正路径：替换旧回单后若新集一致则推进版本，否则同样
  隔离新回单、保留旧的最近有效状态；
- 分组：未声明 `groups` 时，以计数回单覆盖的查询为超边做并查集，连通分量即
  最大独立组；声明 `groups` 时校验计数约束不得跨组。可发布条件：组内全部查询
  双榜确定、无跨组计数约束、声明的 `countRequests` 均已应答。
- 发布物与全局评估使用同一个纯函数 `evaluateReview`；指纹覆盖候选得分、榜单、
  合格标签与评审状态，重放同一回单序列得到相同指纹（测试覆盖）。

## 与既有库的关系

不修改既有训练/指标口径；评审层复用 `objective/dcg.js`（`dcg/idealDcg`）、
`objective/order.js`（`rankedIndices` 稳定排序）与 `boost/score.js` 的累加顺序，
并在 `src/index.js` 追加导出。`examples/workflows.js` 新增 `review` 工作流，
其脚本 `examples/review-scenario.js` 用合成双站数据完整演示上述流程并内置断言。
