import { evaluateRanking } from './evaluate.js';

export function compareRankers(candidate, baseline, groups, cutoff) {
  if (candidate.schema.length !== baseline.schema.length || candidate.schema.some((name, i) => name !== baseline.schema[i])) {
    throw new RangeError('Ranking schemas are incompatible');
  }
  const left = evaluateRanking(candidate, groups, cutoff);
  const right = evaluateRanking(baseline, groups, cutoff);
  const byQuery = left.groups.map((row, i) => ({ id: row.id, change: row.ndcg === null ? null : row.ndcg - right.groups[i].ndcg }));
  return { meanChange: left.mean === null ? null : left.mean - right.mean, byQuery };
}
