# Gain Canopy

面向查询的梯度提升排序树。对分组相关性样本按当前榜单折损变化计算成对梯度，拟合带缺失值方向的 Newton 回归树，交付可复评的排序器。支持分站协同训练：原始特征行不出站，各站共同训练与集中训练逐位一致的模型，并生成可复核的逐轮回传记录。

## 快速运行

在 Node.js 20.20.2 下验证，使用 ESM 和 Node.js 标准库。进入本仓目录即可运行。

```bash
npm run build
npm run demo
npm run demo:federated
```

`npm run demo` 与 `npm run demo:federated` 每行输出一条 JSON，包含工作流名和实际结果。合成输入在 `examples/workflows.js` 与 `examples/federated.js`，库入口为 `src/index.js`。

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
| 分站协同训练一致 | `npm run demo:federated -- federated-train` | 结构、榜位与集中训练一致，交接数据不含原始特征行 |
| 回传记录复核 | `npm run demo:federated -- federated-review` | 诚实日志逐轮复核与数据层核对通过 |
| 记录纠正保留树 | `npm run demo:federated -- federated-record-repair` | 缺项、报错、篡改判为记录问题，纠正后通过且树保留 |
| 偏差定位续训 | `npm run demo:federated -- federated-deviation-resume` | 首个偏差轮定位，保留正确前缀续训后复核对集中训练一致 |
| 换站换序同结论 | `npm run demo:federated -- federated-reassignment` | 分站布局与回传顺序不影响树、指标与复核结论 |
| 协同训练并列语义 | `npm run demo:federated -- federated-ties` | 无有效标注查询的 NDCG 为空且不计入均值 |

部署形态为进程内库。项目规格见 [PROJECT_SPEC.md](PROJECT_SPEC.md)。合成演示覆盖公开接口和代表性边界，独立测试套件后续建设。
