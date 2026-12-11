# Gain Canopy 项目规格

需要以显式相关性标注学习查询级排序器的搜索和推荐工程师可以通过公开 API 完成以下流程。对分组相关性样本按当前榜单折损变化计算成对梯度，拟合带缺失值方向的 Newton 回归树，交付可复评的排序器。

## 输入与实体

分组查询、候选标识、特征顺序、可空数值向量和 0 到 16 的整数相关性。

- 面向查询的梯度提升排序树。每轮用当前组内分数重算榜位导数。
- 查询和候选。候选标识只需组内唯一。
- 特征与缺失。空值的树方向保存到模型。

## 模块职责

- `src/data` 负责查询分组与输入约束。
- `src/objective` 负责NDCG 折损与成对导数。
- `src/tree` 负责分裂扫描、缺失路由和 Newton 叶。
- `src/boost` 负责逐轮更新分数。
- `src/metric` 负责分组评估。
- `src/serve` 负责排序服务、解释、重要性和比对。

## API 与验证

- `trainRanking` 计算查询内交换权重，随后按 Newton 增益拟合并累加。九轮后指标高于初始。非法训练参数拒绝。
- `rankQuery` 验证特征及查询组，随后执行各树再稳定排序。最高相关性候选排头两名。特征维数不符拒绝。
- `explainCandidate` 读取空值，随后按树的缺失方向解释结果。空值分值和路径对应训练分裂。NaN 拒绝。
- `evaluateRanking` 按模型排序，随后对照等级折损和理想序。榜深二的指标和理想值可手算。非法榜深拒绝。
- `compareRankers` 训练无有效分裂的基线，随后按一致查询计算增益。查询级差等于样例总平均差。特征声明不兼容拒绝。
- `explainCandidate` 读取候选路径，随后累加每棵树的贡献。路径贡献之和与排名分数一致。未知维数拒绝。
- `summarizeFeatures` 聚合训练树节点收益，随后按总收益归一。非信号列贡献为零，信号列占比为一。退化树总收益为零。
- `trainRanking / evaluateRanking` 训练全零标注查询，随后保序排序并评价。并列顺序稳定，NDCG 为空。重复组 ID 拒绝。

`npm run build` 校验入口并加载运行依赖图。`npm run demo` 以合成数据调用发布入口，输出可独立复算的结果。独立测试套件后续建设。

## 分布式双模型上线评审（`src/review`）

上线评审同时试跑两套已训练排序树。候选的不同特征由不同站垂直持有，标签为可缺二值判断，计数回单的覆盖范围可重叠。新增评审层在不改变训练与既有 NDCG 口径的前提下提供：

- `protocol.js`：请求校验、模型分裂节点索引、站方特征回单签发（只含 `left/right` 路由判定或 `missing` 确认，不含原始特征值）与隐私区间审计；
- `routing.js`：回单驱动的符号路由。未回传且会改变结果的节点使候选/查询保持 `pending` 并给出可达分数区间；确认缺失后按节点 `missingLeft` 路由；确定分数的累加顺序与 `ensembleScore` 相同，榜单复用 `rankedIndices`，同分按原查询次序；
- `labels.js`：二值标签变量、一元标签回单与重叠基数计数约束的传播求解与全合法补全枚举；每个补全用同一 cutoff、同一补全计算双榜 NDCG 与整批新旧差，理想增益为零的查询沿用 `ndcg=null` 跳过语义，整批无有效指标记 `invalid`；
- `decide.js`：整批 Δ 可达范围、门槛分类（`Δ >= threshold` 为达标）、全补全同类才定案、相反判定/无有效指标见证，以及单项标签或计数回报的定案探针；
- `session.js`：证据归约会话。回单入库区分 accepted/duplicate/rejected/conflict；冲突给出冲突来源与最小矛盾核并隔离新回单、保留最近有效结果；批量补证迁移区分 `newly-finalized / still-undecided / maintained`；按计数超图连通分量或声明分组推导可独立发布组，发布物含逐候选得分、榜单、合格补标、评审状态与 SHA-256 指纹，重放同证据一致；
- `central.js`：完整特征行 + 既有 `evaluateScores` 的集中对照与一致性核对。

公开入口从 `src/index.js` 导出 `ReviewSession / runReview / evaluateReview / deriveGroups / issueStationReceipts / auditFeaturePrivacy / verifyRoutingConsistency / centralCompletionComparison` 等；端到端演示为 `npm run demo -- review`（`examples/review-scenario.js`），测试为 `npm test`（`test/`）。详见 [REVIEW.md](REVIEW.md)。
