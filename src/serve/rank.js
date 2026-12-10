import { group } from '../data/group.js';
import { rankedIndices } from '../objective/order.js';
import { ensembleScore } from '../boost/score.js';

export function rankQuery(model, input) {
  const normalized = group(input, model.schema.length, false);
  const scores = normalized.items.map((item) => ensembleScore(model.trees, model.rate, item.features));
  return rankedIndices(scores).map((i) => ({ id: normalized.items[i].id, score: scores[i] }));
}
