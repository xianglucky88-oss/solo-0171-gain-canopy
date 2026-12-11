import { exactToDouble } from './exact.js';

export function partitionValue({ g, h }, l2) {
  const gradient = exactToDouble(g);
  return gradient * gradient / (exactToDouble(h) + l2);
}

export function leafResponse({ g, h }, l2) {
  return exactToDouble(g) / (exactToDouble(h) + l2);
}
