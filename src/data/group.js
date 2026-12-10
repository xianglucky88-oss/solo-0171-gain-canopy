import { vector } from './features.js';

export function group(input, width, labeled) {
  if (typeof input.id !== 'string' || !input.id || !Array.isArray(input.items) || !input.items.length || input.items.length > 512) {
    throw new RangeError('Invalid query or candidate count');
  }
  const ids = new Set();
  const items = input.items.map((item) => {
    if (typeof item.id !== 'string' || !item.id || ids.has(item.id)) throw new RangeError('Candidate identifiers must be unique within a query');
    ids.add(item.id);
    if (labeled && (!Number.isInteger(item.grade) || item.grade < 0 || item.grade > 16)) throw new RangeError('Grade must be an integer in [0, 16]');
    return { id: item.id, features: vector(item.features, width), grade: labeled ? item.grade : undefined };
  });
  return { id: input.id, items };
}
