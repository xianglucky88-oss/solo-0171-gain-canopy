import { digest, canonical, pathKey } from './canonical.js';
import { exactParse, exactAdd, exactZero, exactSerialize } from '../tree/exact.js';
import { scoreCommitment } from './state.js';
import { nodesRecord } from './aggregate.js';

const HEX_DIGEST = /^[0-9a-f]{64}$/;
const INTEGER_STRING = /^-?\d+$/;

export function recordDigest(record) {
  return digest({
    manifest: record.manifest,
    round: record.round,
    station: record.station,
    coverage: record.coverage,
    scores: record.scores,
    nodes: record.nodes,
  });
}

// 分站某一轮的回传记录：绑定清单摘要、轮次、候选归属与进入该轮的分值承诺，
// 内容只有按 (节点, 特征, 取值) 聚合的精确矩，不含任何原始特征行。
export function buildRecord(deployment, station, round, nodes) {
  const record = {
    manifest: deployment.manifestDigest,
    round,
    station: station.id,
    coverage: deployment.manifest.assignments[station.id].map(([queryId, candidateId]) => [queryId, candidateId]),
    scores: scoreCommitment(station),
    nodes: nodesRecord(nodes),
  };
  return { ...record, digest: recordDigest(record) };
}

function isExactPair(value) {
  return Array.isArray(value) && value.length === 2
    && typeof value[0] === 'string' && INTEGER_STRING.test(value[0])
    && Number.isInteger(value[1]) && Math.abs(value[1]) <= 4096;
}

function isMomentTriple(value) {
  return Array.isArray(value) && value.length === 3 && isExactPair(value[0]) && isExactPair(value[1])
    && Number.isInteger(value[2]) && value[2] >= 0;
}

function isValidColumn(column) {
  if (typeof column !== 'object' || column === null || !isMomentTriple(column.missing) || !Array.isArray(column.values)) return false;
  let previous = -Infinity;
  for (const entry of column.values) {
    if (!Array.isArray(entry) || entry.length !== 4 || typeof entry[0] !== 'number' || !Number.isFinite(entry[0])) return false;
    if (!(entry[0] > previous)) return false;
    previous = entry[0];
    if (!isMomentTriple([entry[1], entry[2], entry[3]])) return false;
  }
  return true;
}

function columnTotal(column) {
  let g = exactZero();
  let h = exactZero();
  let n = column.missing[2];
  g = exactAdd(g, exactParse(column.missing[0]));
  h = exactAdd(h, exactParse(column.missing[1]));
  for (const entry of column.values) {
    g = exactAdd(g, exactParse(entry[1]));
    h = exactAdd(h, exactParse(entry[2]));
    n += entry[3];
  }
  return [exactSerialize(g), exactSerialize(h), n];
}

// 记录中每个节点的行数（按路径索引），供完整性不变量核对。
export function recordNodeCounts(record) {
  const counts = new Map();
  for (const node of record.nodes) counts.set(pathKey(node.path), columnTotal(node.columns[0])[2]);
  return counts;
}

// 校验一条回传记录：形态、摘要完整性、节点内各特征总量一致性、以及与清单/轮次/归属的绑定。
// 返回 null 表示有效，否则返回 { reason, detail }。
export function validateRecord(record, context) {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    return { reason: 'malformed-record', detail: 'Record must be an object' };
  }
  const shaped = typeof record.manifest === 'string' && HEX_DIGEST.test(record.manifest)
    && Number.isInteger(record.round) && record.round >= 0
    && typeof record.station === 'string' && record.station.length > 0
    && Array.isArray(record.coverage)
    && record.coverage.every((entry) => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && typeof entry[1] === 'string')
    && typeof record.scores === 'string' && HEX_DIGEST.test(record.scores)
    && Array.isArray(record.nodes)
    && record.nodes.every((node) => typeof node === 'object' && node !== null
      && Array.isArray(node.path) && node.path.every((step) => step === 0 || step === 1)
      && Array.isArray(node.columns) && node.columns.length === context.width
      && node.columns.every(isValidColumn))
    && typeof record.digest === 'string' && HEX_DIGEST.test(record.digest);
  if (!shaped) return { reason: 'malformed-record', detail: 'Record fields are missing or ill-typed' };
  if (recordDigest(record) !== record.digest) return { reason: 'digest-mismatch', detail: 'Record content does not match its digest' };
  for (const node of record.nodes) {
    const totals = node.columns.map(columnTotal);
    for (let feature = 1; feature < totals.length; feature++) {
      const [g, h, n] = totals[feature];
      if (g[0] !== totals[0][0][0] || g[1] !== totals[0][0][1] || h[0] !== totals[0][1][0] || h[1] !== totals[0][1][1] || n !== totals[0][2]) {
        return { reason: 'inconsistent-record', detail: 'Feature totals disagree within a node' };
      }
    }
  }
  // 完整性：每行都经过根节点，根节点行数必须等于该站声明的归属候选数。
  const root = record.nodes.find((node) => node.path.length === 0);
  const rootCount = root ? columnTotal(root.columns[0])[2] : 0;
  if (rootCount !== record.coverage.length) {
    return root
      ? { reason: 'incomplete-record', detail: 'Root row count does not match record coverage' }
      : { reason: 'missing-node', detail: 'Record does not report the root node' };
  }
  if (record.manifest !== context.manifestDigest) return { reason: 'manifest-binding', detail: 'Record binds a different manifest' };
  if (record.round !== context.round) return { reason: 'round-mismatch', detail: `Record belongs to round ${record.round}` };
  if (!context.manifest.stations.includes(record.station)) return { reason: 'unknown-station', detail: record.station };
  if (canonical(record.coverage) !== canonical(context.manifest.assignments[record.station])) {
    return { reason: 'coverage-mismatch', detail: 'Record coverage differs from the manifest' };
  }
  return null;
}
