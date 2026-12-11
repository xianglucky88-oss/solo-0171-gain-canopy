import { createHash } from 'node:crypto';

const view = new DataView(new ArrayBuffer(8));

export function doubleBits(value) {
  view.setFloat64(0, value === 0 ? 0 : value);
  return view.getBigUint64(0).toString(16).padStart(16, '0');
}

export function canonical(value) {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Non-finite number in canonical form');
    return JSON.stringify(value === 0 ? 0 : value);
  }
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`;
  if (typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  throw new TypeError('Unsupported value in canonical form');
}

export function digest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function pathKey(path) {
  return path.join('.');
}

export function valueKey(value) {
  return canonical(value);
}
