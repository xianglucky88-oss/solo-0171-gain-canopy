import { featureImportance } from '../tree/importance.js';

export function summarizeFeatures(model) {
  const totals = featureImportance(model.trees, model.schema);
  const gain = totals.reduce((sum, item) => sum + item.gain, 0);
  return totals.map((item) => ({ ...item, share: gain === 0 ? 0 : item.gain / gain }));
}
