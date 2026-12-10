import { featureSplits } from './feature-splits.js';
import { partitionValue } from './newton.js';

export function chooseSplit(rows, total, options) {
  let best = null;
  const parentValue = partitionValue(total, options.l2);
  for (let feature = 0; feature < rows[0].features.length; feature++) {
    const candidate = featureSplits(rows, feature, parentValue, options);
    if (candidate && (!best || candidate.gain > best.gain)) best = candidate;
  }
  return best;
}
