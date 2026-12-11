# Gain Canopy

面向查询的梯度提升排序树。对分组相关性样本按当前榜单折损变化计算成对梯度，拟合带缺失值方向的 Newton 回归树，交付可复评的排序器。

## 快速运行

在 Node.js 20.20.2 下验证，使用 ESM 和 Node.js 标准库。进入本仓目录即可运行。

```bash
npm run build
npm run demo
npm test
```

`npm run demo` 每行输出一条 JSON，包含工作流名和实际结果。合成输入在 `examples/workflows.js`，库入口为 `src/index.js`。

`npm run demo -- review` 运行分布式双模型上线评审端到端场景（特征站回单、待定门控、重叠计数补标、NDCG 可达范围、门槛定案/见证/探针、冲突隔离、分组独立发布与集中对账），脚本见 `examples/review-scenario.js`，协议与 API 见 [REVIEW.md](REVIEW.md)。`npm test` 运行 `test/` 下的 node:test 套件。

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
| 分布式双模型上线评审 | `npm run demo -- review` | 回单不还原特征行；范围/见证/定案/冲突/分组可核对 |

部署形态为进程内库。项目规格见 [PROJECT_SPEC.md](PROJECT_SPEC.md)，分布式评审子系统见 [REVIEW.md](REVIEW.md)。合成演示覆盖公开接口和代表性边界，`npm test` 提供评审子系统的独立测试套件。
