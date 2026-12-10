export function featureImportance(trees, schema) {
  const totals = schema.map((name) => ({ name, splits: 0, gain: 0 }));
  const pending = [...trees];
  while (pending.length) {
    const node = pending.pop();
    if (Object.hasOwn(node, 'value')) continue;
    totals[node.feature].splits++;
    totals[node.feature].gain += node.gain;
    pending.push(node.left, node.right);
  }
  return totals;
}
