export function goesLeft(split, features) {
  const value = features[split.feature];
  return value === null ? split.missingLeft : value <= split.threshold;
}

export function routeRows(rows, split) {
  const result = [[], []];
  for (const row of rows) result[goesLeft(split, row.features) ? 0 : 1].push(row);
  return result;
}
