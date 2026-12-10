export function featureSchema(names) {
  if (!Array.isArray(names) || !names.length || names.length > 128 || names.some((n) => typeof n !== 'string' || !n) || new Set(names).size !== names.length) {
    throw new RangeError('Expected unique feature names');
  }
  return Object.freeze([...names]);
}

export function vector(features, width) {
  if (!Array.isArray(features) || features.length !== width || features.some((f) => f !== null && !Number.isFinite(f))) {
    throw new RangeError('Features must be null or finite numbers in schema order');
  }
  return [...features];
}
