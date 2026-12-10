import { group } from './group.js';

export function dataset(groups, width) {
  if (!Array.isArray(groups) || !groups.length) throw new RangeError('Expected labeled query groups');
  const ids = new Set();
  return groups.map((input) => {
    const result = group(input, width, true);
    if (ids.has(result.id)) throw new RangeError('Duplicate query');
    ids.add(result.id);
    return result;
  });
}
