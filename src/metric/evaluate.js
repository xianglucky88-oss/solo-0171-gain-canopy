import { idealDcg, dcg } from '../objective/dcg.js';
import { rankedIndices } from '../objective/order.js';

export function evaluateScores(groups, scores, cutoff) {
  const records = groups.map((query, index) => {
    const grades = query.items.map((item) => item.grade);
    const ideal = idealDcg(grades, cutoff);
    const observed = dcg(rankedIndices(scores[index]), grades, cutoff);
    return { id: query.id, dcg: observed, ideal, ndcg: ideal > 0 ? observed / ideal : null };
  });
  const included = records.filter((item) => item.ndcg !== null);
  return { groups: records, included: included.length, mean: included.length ? included.reduce((sum, row) => sum + row.ndcg, 0) / included.length : null };
}
