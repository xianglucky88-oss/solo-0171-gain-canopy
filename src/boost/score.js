import { treeResponse } from '../tree/infer.js';

export function ensembleScore(trees, rate, features, trace) {
  let total = 0;
  for (const [round, tree] of trees.entries()) {
    const path = trace ? [] : undefined;
    const contribution = treeResponse(tree, features, path) * rate;
    total += contribution;
    if (trace) trace.push({ round, contribution, path });
  }
  return total;
}
