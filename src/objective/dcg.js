import { relevanceGain } from './gain.js';
import { discount } from './discount.js';

export function dcg(order, grades, cutoff) {
  return order.slice(0, cutoff).reduce((sum, index, rank) => sum + relevanceGain(grades[index]) * discount(rank, cutoff), 0);
}

export function idealDcg(grades, cutoff) {
  return dcg(grades.map((_, i) => i).sort((a, b) => grades[b] - grades[a]), grades, cutoff);
}
