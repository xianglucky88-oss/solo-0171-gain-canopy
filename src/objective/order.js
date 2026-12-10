export function rankedIndices(scores) {
  return scores.map((_, index) => index).sort((a, b) => scores[b] - scores[a] || a - b);
}

export function inverseOrder(indices) {
  const positions = Array(indices.length);
  indices.forEach((index, rank) => { positions[index] = rank; });
  return positions;
}
