import { groupLambdas } from '../objective/lambdas.js';
import { treeResponse } from '../tree/infer.js';
import { rankedIndices } from '../objective/order.js';
import { queryEvaluation, summarizeEvaluations } from '../metric/evaluate.js';
import { doubleBits, digest } from './canonical.js';

// 分站侧状态操作。协调端不调用本模块：分数、导数、指标与榜位都在分站集体内部产生，
// 只有查询级指标与榜位顺序会随训练日志上报。

export function resetScores(deployment) {
  for (const station of deployment.stations) for (const row of station.rows) row.score = 0;
}

export function advanceScores(deployment, tree, rate) {
  for (const station of deployment.stations) {
    for (const row of station.rows) row.score += rate * treeResponse(tree, row.features);
  }
}

// 同一查询的候选可能分处不同站：各站把本查询候选的 (分数, 标注) 交给查询主站（持有组内首个候选的站），
// 主站按集中训练同一函数计算成对导数并回发给持有站。交换的只有分数与标注，不是特征行。
export function exchangeLambdas(deployment, cutoff) {
  for (const query of deployment.queries) {
    const grades = query.holders.map((holder) => holder.row.grade);
    const scores = query.holders.map((holder) => holder.row.score);
    const { gradient, hessian } = groupLambdas(grades, scores, cutoff);
    query.holders.forEach((holder, index) => {
      holder.row.g = gradient[index];
      holder.row.h = hessian[index];
    });
  }
}

export function collectMetrics(deployment, cutoff) {
  return summarizeEvaluations(deployment.queries.map((query) => queryEvaluation(
    query.id,
    query.holders.map((holder) => holder.row.grade),
    query.holders.map((holder) => holder.row.score),
    cutoff,
  )));
}

export function collectRanks(deployment) {
  return deployment.queries.map((query) => ({
    id: query.id,
    order: rankedIndices(query.holders.map((holder) => holder.row.score)).map((index) => query.holders[index].row.id),
  }));
}

// 进入某轮的分值承诺：只含各候选分值位形的摘要，不暴露分值本身。
export function scoreCommitment(station) {
  return digest(station.rows.map((row) => [row.queryId, row.id, doubleBits(row.score)]));
}
