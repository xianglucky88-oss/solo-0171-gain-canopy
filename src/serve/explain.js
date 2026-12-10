import { vector } from '../data/features.js';
import { ensembleScore } from '../boost/score.js';

export function explainCandidate(model, features) {
  const contributions = [];
  const score = ensembleScore(model.trees, model.rate, vector(features, model.schema.length), contributions);
  return { score, contributions };
}
