import { goesLeft } from '../tree/route.js';
import { exactFromDouble, exactAdd, exactZero, exactSerialize, exactParse } from '../tree/exact.js';
import { pathKey, valueKey } from './canonical.js';

// 按 (节点, 特征, 取值) 聚合的精确矩。每行的梯度与曲率以 float64 原值进入精确累加，
// 和值与分站划分、回传顺序无关；记录中只出现聚合后的 (尾数, 指数) 对，不出现单行数据。

export function emptyColumns(width) {
  return Array.from({ length: width }, () => ({ missing: { g: exactZero(), h: exactZero(), n: 0 }, values: new Map() }));
}

function accumulateRow(columns, row) {
  const g = exactFromDouble(row.g);
  const h = exactFromDouble(row.h);
  for (let feature = 0; feature < columns.length; feature++) {
    const value = row.features[feature];
    const column = columns[feature];
    if (value === null) {
      column.missing.g = exactAdd(column.missing.g, g);
      column.missing.h = exactAdd(column.missing.h, h);
      column.missing.n += 1;
    } else {
      const key = valueKey(value);
      let entry = column.values.get(key);
      if (!entry) {
        entry = [value === 0 ? 0 : value, exactZero(), exactZero(), 0];
        column.values.set(key, entry);
      }
      entry[1] = exactAdd(entry[1], g);
      entry[2] = exactAdd(entry[2], h);
      entry[3] += 1;
    }
  }
}

// 训练期间某一层：分站把每行路由到当前活动节点并聚合矩。已落入已定叶子的行不再参与。
export function stationContribution(station, skeleton, activePaths, width) {
  const active = new Set(activePaths.map(pathKey));
  const nodes = new Map();
  for (const row of station.rows) {
    const path = [];
    while (skeleton.has(pathKey(path))) {
      const split = skeleton.get(pathKey(path));
      path.push(goesLeft(split, row.features) ? 0 : 1);
    }
    const key = pathKey(path);
    if (!active.has(key)) continue;
    let columns = nodes.get(key);
    if (!columns) {
      columns = emptyColumns(width);
      nodes.set(key, columns);
    }
    accumulateRow(columns, row);
  }
  return nodes;
}

// 复核/重签期间：沿已生成的整棵树路由，每个经过的节点都累计该行的矩。
export function rowTreeContributions(station, tree, width) {
  const nodes = new Map();
  for (const row of station.rows) {
    const path = [];
    let node = tree;
    for (;;) {
      const key = pathKey(path);
      let columns = nodes.get(key);
      if (!columns) {
        columns = emptyColumns(width);
        nodes.set(key, columns);
      }
      accumulateRow(columns, row);
      if (Object.hasOwn(node, 'value')) break;
      const left = goesLeft(node, row.features);
      path.push(left ? 0 : 1);
      node = left ? node.left : node.right;
    }
  }
  return nodes;
}

function comparePaths(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

// 节点矩的记录形态：取值按键排序、节点按 (深度, 路径) 排序，精确和值以 [尾数, 指数] 表示。
export function nodesRecord(nodes) {
  return [...nodes.entries()].map(([key, columns]) => ({
    path: key === '' ? [] : key.split('.').map(Number),
    columns: columns.map((column) => ({
      missing: [exactSerialize(column.missing.g), exactSerialize(column.missing.h), column.missing.n],
      values: [...column.values.values()].sort((a, b) => a[0] - b[0]).map(([value, g, h, n]) => [value, exactSerialize(g), exactSerialize(h), n]),
    })),
  })).sort((a, b) => a.path.length - b.path.length || comparePaths(a.path, b.path));
}

function mergeExactColumn(target, g, h, n) {
  target.g = exactAdd(target.g, g);
  target.h = exactAdd(target.h, h);
  target.n += n;
}

function mergeColumns(target, source) {
  for (let feature = 0; feature < target.length; feature++) {
    mergeExactColumn(target[feature].missing, source[feature].missing.g, source[feature].missing.h, source[feature].missing.n);
    for (const [value, g, h, n] of source[feature].values.values()) {
      const key = valueKey(value);
      const acc = target[feature].values;
      let entry = acc.get(key);
      if (!entry) {
        entry = [value, exactZero(), exactZero(), 0];
        acc.set(key, entry);
      }
      entry[1] = exactAdd(entry[1], g);
      entry[2] = exactAdd(entry[2], h);
      entry[3] += n;
    }
  }
}

// 协调端合并各站同一层的贡献。
export function mergeContributionMaps(maps, width) {
  const merged = new Map();
  for (const map of maps) {
    for (const [key, columns] of map) {
      let target = merged.get(key);
      if (!target) {
        target = emptyColumns(width);
        merged.set(key, target);
      }
      mergeColumns(target, columns);
    }
  }
  return merged;
}

// 复核方合并各站回传记录（[尾数, 指数] 形态）。
export function mergeRecords(records, width) {
  const merged = new Map();
  for (const record of records) {
    for (const node of record.nodes) {
      const key = pathKey(node.path);
      let target = merged.get(key);
      if (!target) {
        target = emptyColumns(width);
        merged.set(key, target);
      }
      for (let feature = 0; feature < width; feature++) {
        const acc = target[feature];
        const column = node.columns[feature];
        mergeExactColumn(acc.missing, exactParse(column.missing[0]), exactParse(column.missing[1]), column.missing[2]);
        for (const [value, g, h, n] of column.values) {
          const vKey = valueKey(value);
          let entry = acc.values.get(vKey);
          if (!entry) {
            entry = [value, exactZero(), exactZero(), 0];
            acc.values.set(vKey, entry);
          }
          entry[1] = exactAdd(entry[1], exactParse(g));
          entry[2] = exactAdd(entry[2], exactParse(h));
          entry[3] += n;
        }
      }
    }
  }
  return merged;
}
