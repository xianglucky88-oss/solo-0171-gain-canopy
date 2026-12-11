import { idealDcg, dcg } from '../objective/dcg.js';
import { rankedIndices } from '../objective/order.js';

export function queryEvaluation(id, grades, scores, cutoff) {
  const ideal = idealDcg(grades, cutoff);
  const observed = dcg(rankedIndices(scores), grades, cutoff);
  return { id, dcg: observed, ideal, ndcg: ideal > 0 ? observed / ideal : null };
}

export function summarizeEvaluations(records) {
  const included = records.filter((item) => item.ndcg !== null);
  return { groups: records, included: included.length, mean: included.length ? included.reduce((sum, row) => sum + row.ndcg, 0) / included.length : null };
}

export function evaluateScores(groups, scores, cutoff) {
  return summarizeEvaluations(groups.map((query, index) => queryEvaluation(query.id, query.items.map((item) => item.grade), scores[index], cutoff)));
}
