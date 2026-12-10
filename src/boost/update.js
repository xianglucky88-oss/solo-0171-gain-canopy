import { treeResponse } from '../tree/infer.js';

export function nextScores(groups, previous, tree, rate) {
  return groups.map((group, g) => group.items.map((item, index) => previous[g][index] + rate * treeResponse(tree, item.features)));
}
