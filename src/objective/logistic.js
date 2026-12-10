export function pairSlope(margin) {
  const tail = Math.exp(-Math.abs(margin));
  const wrong = (margin >= 0 ? tail : 1) / (1 + tail);
  const curvature = tail / (1 + tail) ** 2;
  return { wrong, curvature };
}
