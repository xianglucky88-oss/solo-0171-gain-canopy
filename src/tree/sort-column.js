import { moments, pushMoment } from './moments.js';

export function sortColumn(rows, feature) {
  const missing = moments();
  const present = [];
  for (const row of rows) {
    if (row.features[feature] === null) pushMoment(missing, row);
    else present.push(row);
  }
  present.sort((a, b) => a.features[feature] - b.features[feature]);
  return { present, missing };
}
