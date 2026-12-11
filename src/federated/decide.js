import { partitionValue, leafResponse } from '../tree/newton.js';
import { scanSplits } from '../tree/feature-splits.js';
import { moments as emptyMoments, addMoment } from '../tree/moments.js';
import { pathKey } from './canonical.js';

// 在精确合并的矩上复现集中式分裂扫描：与集中训练共用同一扫描实现与精确累加，
// 因此分裂决定、叶值与后续得分逐位一致。

export function nodeTotal(columns) {
  const total = emptyMoments();
  const first = columns[0];
  addMoment(total, first.missing);
  for (const [, g, h, n] of first.values.values()) addMoment(total, { g, h, n });
  return total;
}

export function decideNode(columns, remainingDepth, options) {
  const total = nodeTotal(columns);
  const leaf = () => ({ leaf: true, value: leafResponse(total, options.l2), count: total.n });
  if (remainingDepth === 0 || total.n < options.minLeaf * 2) return leaf();
  const parentValue = partitionValue(total, options.l2);
  let best = null;
  for (let feature = 0; feature < columns.length; feature++) {
    const column = columns[feature];
    const present = [...column.values.values()].sort((a, b) => a[0] - b[0]).map(([value, g, h, n]) => [value, { g, h, n }]);
    const candidate = scanSplits(present, column.missing, parentValue, options);
    if (candidate !== null && (best === null || candidate.gain > best.gain)) best = { feature, ...candidate };
  }
  if (best === null) return leaf();
  return { leaf: false, split: best };
}

export function assembleTree(decisions) {
  const build = (path) => {
    const decision = decisions.get(pathKey(path));
    if (decision.leaf) return Object.freeze({ value: decision.value, count: decision.count });
    return Object.freeze({ ...decision.split, left: build([...path, 0]), right: build([...path, 1]) });
  };
  return build([]);
}
