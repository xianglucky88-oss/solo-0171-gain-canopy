import { moments, pushMoment, sumMoments, mergeMoments, removeMoments } from './moments.js';
import { sortColumn } from './sort-column.js';
import { splitGain } from './split-gain.js';

export function featureSplits(rows, feature, parentValue, options) {
  const { present, missing } = sortColumn(rows, feature);
  const total = sumMoments(present);
  const left = moments();
  let winner = null;
  function consider(threshold, missingLeft, low, high) {
    const gain = splitGain(low, high, parentValue, options);
    if (gain > options.minGain && (!winner || gain > winner.gain)) winner = { feature, threshold, missingLeft, gain };
  }
  for (let i = 0; i < present.length; i++) {
    pushMoment(left, present[i]);
    const observed = present[i].features[feature];
    if (i + 1 < present.length && observed === present[i + 1].features[feature]) continue;
    const right = removeMoments(total, left);
    if (right.n > 0) consider(observed, true, mergeMoments(left, missing), right);
    consider(observed, false, left, mergeMoments(right, missing));
  }
  return winner;
}
