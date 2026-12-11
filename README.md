# Gain Canopy

面向查询的梯度提升排序树。对分组相关性样本按当前榜单折损变化计算成对梯度，拟合带缺失值方向的 Newton 回归树，交付可复评的排序器。

## 快速运行

在 Node.js 20.20.2 下验证，使用 ESM 和 Node.js 标准库。进入本仓目录即可运行。

```bash
npm run build
npm run demo
```

`npm run demo` 每行输出一条 JSON，包含工作流名和实际结果。合成输入在 `examples/workflows.js`，库入口为 `src/index.js`。

## 多站共用设置试调

`src/tune` 在同一份已训练排序树之上实现跨站共用设置试调。原始特征留在各站，汇总方只接收模型得分、名次、达标状态与改动证据。

```bash
npm run tune            # 运行全部八个试调工作流
npm run tune -- actual  # 只运行实际读数纠偏工作流
```

| 工作流 | 覆盖的规则 |
| --- | --- |
| `tuning` | 本地完整记录出榜、按批次/查询/完整设置查询、集中排序一致性（容差核对）、最低成本共用设置 |
| `resend` | 同一份评估重发不增加证据 |
| `conflict` | 内容冲突保留来源并保留最近有效结论 |
| `mismatch` | 读数批次与查询不符时指出来源并拒收 |
| `insufficient` | 证据不足以确定全组最优时拒绝定案 |
| `infeasible` | 无任何设置让所有目标进榜时判定无解 |
| `actual` | 实际读数另成一批，核对偏离与达标，再求最低成本纠偏 |
| `independent` | 互不共用可调项的查询组拆成独立组件，可独立发布 |

公开入口：`createRegistry`（登记查询、目标、榜深、可调项顺序、合法值与费用并构建组件）、`createStation`（本地评估、分批交接、实际读数）、`createAggregator`（汇总、查重、冲突留痕、容差一致性核对、定案）、`minimumCorrection`（基于实际读数的最低成本纠偏）。同分沿用原候选顺序，同成本按登记的可调项与选值顺序取第一份。


## 输入与运行结果

分组查询、候选标识、特征顺序、可空数值向量和 0 到 16 的整数相关性。

| 工作流 | 单项命令 | 结果 |
| --- | --- | --- |
| 榜单目标提升 | `npm run demo -- train` | 九轮后指标高于初始 |
| 未见查询排名 | `npm run demo -- rank` | 最高相关性候选排头两名 |
| 真实缺失值方向 | `npm run demo -- missing` | 空值分值和路径对应训练分裂 |
| NDCG 截止榜深 | `npm run demo -- cutoff` | 榜深二的指标和理想值可手算 |
| 查询级排名对照 | `npm run demo -- comparison` | 查询级差等于样例总平均差 |
| 候选贡献分解 | `npm run demo -- explanation` | 路径贡献之和与排名分数一致 |
| 真实分裂收益占比 | `npm run demo -- importance` | 非信号列贡献为零，信号列占比为一 |
| 无有效标签的并列行为 | `npm run demo -- ties` | 并列顺序稳定，NDCG 为空 |

部署形态为进程内库。项目规格见 [PROJECT_SPEC.md](PROJECT_SPEC.md)。合成演示覆盖公开接口和代表性边界，独立测试套件后续建设。
