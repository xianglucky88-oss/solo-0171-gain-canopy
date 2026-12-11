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

除梯度提升排序器的 8 个既有工作流外，`round` 工作流演示**整轮联合展示调度**：跨查询内容唯一约束下先最大化填充位置、再最大化按项目位置折损的模型得分和，支持现场回执分组锁定、冲突整组拒绝并保留上一次有效安排、最小 Hall 空位见证，以及按项目相关性增益/折损复核的轮末质量（分母为全轮唯一约束下的最大相关性收益，不锁定已发生展示，分母为零时指标为空）。协议、输入契约与 API 见 [ROUND.md](ROUND.md)，JSON 入口为 `node examples/round-cli.js input.json`（也可 `npm run demo:round`）。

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
| 整轮联合调度与回执 | `npm run demo -- round` | 联合最优榜、冲突拒绝、空位见证与质量复核可手算对账 |

`npm test` 运行 `test/round.test.js`（node:test，13 组），其中包含与暴力枚举对拍的随机优化/见证/分批不变性性质测试。

既有排序器的输入为分组查询、候选标识、特征顺序、可空数值向量和 0 到 16 的整数相关性；各工作流的公开接口与边界见 [PROJECT_SPEC.md](PROJECT_SPEC.md)，整轮调度协议见 [ROUND.md](ROUND.md)。部署形态为进程内库，全部基于 Node.js 标准库、无第三方依赖。
