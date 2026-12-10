import { groupLambdas } from './lambdas.js';

export function derivatives(groups, scores, cutoff) {
  return groups.flatMap((input, g) => {
    const labels = input.items.map((row) => row.grade);
    const { gradient, hessian } = groupLambdas(labels, scores[g], cutoff);
    return input.items.map((item, index) => ({ features: item.features, gradient: gradient[index], hessian: hessian[index] }));
  });
}
