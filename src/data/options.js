export function trainingOptions({ rounds = 12, rate = 0.3, depth = 3, minLeaf = 2, l2 = 1, cutoff = 8, minGain = 0 } = {}) {
  for (const [name, value, low, high] of [['rounds', rounds, 1, 256], ['depth', depth, 0, 10], ['minLeaf', minLeaf, 1, 4096], ['cutoff', cutoff, 1, 512]]) {
    if (!Number.isInteger(value) || value < low || value > high) throw new RangeError(`Invalid ${name}`);
  }
  if (!(rate > 0 && rate <= 1 && l2 > 0 && Number.isFinite(l2) && minGain >= 0 && Number.isFinite(minGain))) {
    throw new RangeError('Invalid rate or regularization');
  }
  return { rounds, rate, depth, minLeaf, l2, cutoff, minGain };
}
