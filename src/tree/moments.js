export function moments() { return { g: 0, h: 0, n: 0 }; }

export function pushMoment(target, row) {
  target.g += row.gradient;
  target.h += row.hessian;
  target.n++;
}

export function mergeMoments(a, b) { return { g: a.g + b.g, h: a.h + b.h, n: a.n + b.n }; }

export function removeMoments(a, b) { return { g: a.g - b.g, h: Math.max(0, a.h - b.h), n: a.n - b.n }; }

export function sumMoments(rows) {
  const sum = moments();
  for (const row of rows) pushMoment(sum, row);
  return sum;
}
