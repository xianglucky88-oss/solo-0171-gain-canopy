import { derivatives } from '../objective/rows.js';
import { growTree } from '../tree/grow.js';
import { nextScores } from './update.js';
import { evaluateScores } from '../metric/evaluate.js';

export function fitTrees(groups, options) {
  let scores = groups.map((query) => query.items.map(() => 0));
  const trees = [];
  const progress = [evaluateScores(groups, scores, options.cutoff).mean];
  for (let step = 0; step < options.rounds; step++) {
    const tree = growTree(derivatives(groups, scores, options.cutoff), options);
    scores = nextScores(groups, scores, tree, options.rate);
    progress.push(evaluateScores(groups, scores, options.cutoff).mean);
    trees.push(tree);
  }
  return { trees, progress: Object.freeze(progress) };
}
