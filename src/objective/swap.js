import { relevanceGain } from './gain.js';
import { discount } from './discount.js';

export function swapMagnitude(highGrade, lowGrade, highRank, lowRank, cutoff, ideal) {
  if (ideal === 0) return 0;
  return (relevanceGain(highGrade) - relevanceGain(lowGrade)) * Math.abs(discount(highRank, cutoff) - discount(lowRank, cutoff)) / ideal;
}
