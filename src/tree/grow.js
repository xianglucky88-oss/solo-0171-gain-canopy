import { sumMoments } from './moments.js';
import { leafResponse } from './newton.js';
import { chooseSplit } from './choose-split.js';
import { routeRows } from './route.js';

export function growTree(rows, options, depth = options.depth) {
  const total = sumMoments(rows);
  const leaf = () => Object.freeze({ value: leafResponse(total, options.l2), count: rows.length });
  if (depth === 0 || rows.length < options.minLeaf * 2) return leaf();
  const split = chooseSplit(rows, total, options);
  if (split === null) return leaf();
  const [left, right] = routeRows(rows, split);
  return Object.freeze({ ...split, left: growTree(left, options, depth - 1), right: growTree(right, options, depth - 1) });
}
