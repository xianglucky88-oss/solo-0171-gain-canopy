import { partitionValue } from './newton.js';

export function splitGain(left, right, parentValue, { l2, minLeaf }) {
  if (left.n < minLeaf || right.n < minLeaf) return -Infinity;
  return 0.5 * (partitionValue(left, l2) + partitionValue(right, l2) - parentValue);
}
