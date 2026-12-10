import { rankedIndices, inverseOrder } from './order.js';
import { idealDcg } from './dcg.js';
import { swapMagnitude } from './swap.js';
import { pairSlope } from './logistic.js';

export function groupLambdas(grades, scores, cutoff) {
  const ranks = inverseOrder(rankedIndices(scores));
  const ideal = idealDcg(grades, cutoff);
  const gradient = grades.map(() => 0);
  const hessian = grades.map(() => 0);
  let pairs = 0;
  for (let i = 0; i < grades.length; i++) {
    for (let j = 0; j < grades.length; j++) {
      if (grades[i] <= grades[j]) continue;
      const weight = swapMagnitude(grades[i], grades[j], ranks[i], ranks[j], cutoff, ideal);
      if (weight === 0) continue;
      const { wrong, curvature } = pairSlope(scores[i] - scores[j]);
      gradient[i] += weight * wrong;
      gradient[j] -= weight * wrong;
      hessian[i] += weight * curvature;
      hessian[j] += weight * curvature;
      pairs++;
    }
  }
  return { gradient, hessian, pairs };
}
