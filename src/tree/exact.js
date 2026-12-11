// 精确二进有理数：每个 float64 都可表示为 m * 2^e（m 为整数）。
// 矩的累加在 (BigInt 尾数, 指数) 上进行，和值精确且与求和顺序无关；
// 规范化（去掉尾数末尾的零位）保证同一和值只有唯一表示。
// 集中训练与协同训练共用同一套精确累加，因此逐位一致。

const view = new DataView(new ArrayBuffer(8));

function normalize(m, e) {
  if (m === 0n) return { m: 0n, e: 0 };
  while (m % 2n === 0n) {
    m /= 2n;
    e += 1;
  }
  return { m, e };
}

export function exactFromDouble(value) {
  view.setFloat64(0, value === 0 ? 0 : value);
  const bits = view.getBigUint64(0);
  const sign = (bits >> 63n) === 1n ? -1n : 1n;
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & 0xfffffffffffffn;
  if (exponent === 0) return normalize(sign * fraction, -1074);
  return normalize(sign * (fraction | 0x10000000000000n), exponent - 1075);
}

export function exactZero() {
  return { m: 0n, e: 0 };
}

export function exactAdd(a, b) {
  if (a.m === 0n) return b;
  if (b.m === 0n) return a;
  if (a.e === b.e) return normalize(a.m + b.m, a.e);
  if (a.e < b.e) return normalize(a.m + (b.m << BigInt(b.e - a.e)), a.e);
  return normalize((a.m << BigInt(a.e - b.e)) + b.m, b.e);
}

export function exactNegate({ m, e }) {
  return { m: -m, e };
}

export function exactToDouble({ m, e }) {
  return Number(m) * 2 ** e;
}

export function exactSerialize({ m, e }) {
  return [m.toString(), e];
}

export function exactParse([m, e]) {
  return { m: BigInt(m), e };
}
