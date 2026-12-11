import { exactZero, exactAdd, exactNegate, exactFromDouble } from './exact.js';

// 矩以精确二进有理数累加：和值与累加顺序无关，因此按行累加、按取值分组累加、
// 以及跨分站分别累加再合并，得到的都是同一个精确值。

export function moments() { return { g: exactZero(), h: exactZero(), n: 0 }; }

export function pushMoment(target, row) {
  target.g = exactAdd(target.g, exactFromDouble(row.gradient));
  target.h = exactAdd(target.h, exactFromDouble(row.hessian));
  target.n++;
}

export function addMoment(target, moment) {
  target.g = exactAdd(target.g, moment.g);
  target.h = exactAdd(target.h, moment.h);
  target.n += moment.n;
}

export function mergeMoments(a, b) { return { g: exactAdd(a.g, b.g), h: exactAdd(a.h, b.h), n: a.n + b.n }; }

// 精确减法不再需要浮点误差的对零钳制：曲率非负，差值在数学上不会为负。
export function removeMoments(a, b) { return { g: exactAdd(a.g, exactNegate(b.g)), h: exactAdd(a.h, exactNegate(b.h)), n: a.n - b.n }; }

export function sumMoments(rows) {
  const sum = moments();
  for (const row of rows) pushMoment(sum, row);
  return sum;
}
