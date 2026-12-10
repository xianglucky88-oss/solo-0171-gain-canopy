import { dataset } from '../data/dataset.js';
import { ensembleScore } from '../boost/score.js';
import { evaluateScores } from '../metric/evaluate.js';

export function evaluateRanking(model, inputs, cutoff = model.cutoff) {
  if (!Number.isInteger(cutoff) || cutoff < 1 || cutoff > 512) throw new RangeError('Invalid metric cutoff');
  const groups = dataset(inputs, model.schema.length);
  const scores = groups.map((query) => query.items.map((item) => ensembleScore(model.trees, model.rate, item.features)));
  return evaluateScores(groups, scores, cutoff);
}
