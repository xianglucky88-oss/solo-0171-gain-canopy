export function discount(rank, cutoff) {
  return rank < cutoff ? 1 / Math.log2(rank + 2) : 0;
}
