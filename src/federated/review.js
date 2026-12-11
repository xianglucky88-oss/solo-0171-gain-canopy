import { trainingOptions } from '../data/options.js';
import { digest, canonical, pathKey } from './canonical.js';
import { mergeRecords } from './aggregate.js';
import { decideNode } from './decide.js';
import { validateRecord, recordNodeCounts } from './record.js';

// 记录层复核：只需实际训练生成的树（模型）、各站回传记录（日志）与归属清单，不需要原始数据。
// 先校验每条记录的完整性与绑定（缺项、报错、篡改、归属错配判为记录问题），
// 再从有效记录重放各轮分裂决定并与实际树对照（不一致判为训练偏差），两类问题严格区分。
export function reviewFederated(model, log, manifest, config, { precision = 1e-9 } = {}) {
  if (!model || !Array.isArray(model.trees) || !Array.isArray(model.schema)) throw new TypeError('Expected a trained model');
  if (!manifest || !Array.isArray(manifest.stations) || typeof manifest.assignments !== 'object' || manifest.assignments === null) {
    throw new TypeError('Expected a station manifest');
  }
  if (!Number.isFinite(precision) || precision <= 0) throw new RangeError('Invalid precision');
  const options = trainingOptions(config);
  const width = model.schema.length;
  const recordProblems = [];
  const deviations = [];
  const verified = [];
  const carried = [];
  const problem = (round, station, reason, detail) => recordProblems.push({ round, station, reason, detail });
  if (!log || typeof log !== 'object' || !Array.isArray(log.rounds)) {
    problem(null, null, 'malformed-log', 'Expected a log with rounds');
    return { ok: false, verified, carried, recordProblems, deviations, firstDeviation: null };
  }
  if (log.manifestDigest !== digest(manifest)) problem(null, null, 'manifest-mismatch', 'Log binds a different manifest');
  if (!log.config || canonical(log.config) !== canonical(options)) problem(null, null, 'config-mismatch', 'Log config differs from the declared config');
  if (log.rounds.length < model.trees.length) problem(null, null, 'missing-rounds', `Log covers ${log.rounds.length} of ${model.trees.length} rounds`);
  log.rounds.forEach((roundLog, index) => {
    if (typeof roundLog !== 'object' || roundLog === null) {
      problem(index, null, 'malformed-round', 'Round entry is not an object');
      return;
    }
    if (roundLog.round !== index) {
      problem(index, null, 'round-sequence', `Entry declares round ${roundLog.round}`);
      return;
    }
    const tree = model.trees[index];
    if (!tree) {
      problem(index, null, 'missing-tree', 'Log round has no corresponding tree');
      return;
    }
    if (roundLog.treeDigest !== digest(tree)) {
      problem(index, null, 'tree-digest-mismatch', 'Log round binds a different tree');
      return;
    }
    if (roundLog.carried === true && roundLog.records == null) {
      carried.push(index);
      return;
    }
    if (!Array.isArray(roundLog.records)) {
      problem(index, null, 'missing-records', 'Round has no station records');
      return;
    }
    const records = new Map();
    const failedStations = new Set();
    let roundOk = true;
    for (const record of roundLog.records) {
      const station = typeof record?.station === 'string' ? record.station : null;
      if (typeof record === 'object' && record !== null && 'error' in record) {
        problem(index, station, 'error-record', String(record.error));
        if (station) failedStations.add(station);
        roundOk = false;
        continue;
      }
      const issue = validateRecord(record, { manifestDigest: log.manifestDigest, manifest, round: index, width });
      if (issue) {
        problem(index, station, issue.reason, issue.detail);
        if (station) failedStations.add(station);
        roundOk = false;
        continue;
      }
      if (records.has(record.station)) {
        problem(index, record.station, 'duplicate-record', 'Station returned more than one record');
        roundOk = false;
        continue;
      }
      records.set(record.station, record);
    }
    for (const station of manifest.stations) {
      if (!records.has(station) && !failedStations.has(station)) {
        problem(index, station, 'missing-record', 'Station returned no record');
        roundOk = false;
      }
    }
    if (!roundOk) return;
    // 完整性不变量：对实际树的每个内部节点，记录中子节点行数之和必须等于父节点行数。
    // 每行都被路由到某个子节点，缺贡献必然破坏该等式，因此缺项在记录层即可识别。
    const internalPaths = [];
    const collectInternal = (path, node) => {
      if (Object.hasOwn(node, 'value')) return;
      internalPaths.push(path);
      collectInternal([...path, 0], node.left);
      collectInternal([...path, 1], node.right);
    };
    collectInternal([], tree);
    for (const record of records.values()) {
      const counts = recordNodeCounts(record);
      for (const path of internalPaths) {
        const parent = counts.get(pathKey(path)) ?? 0;
        const children = (counts.get(pathKey([...path, 0])) ?? 0) + (counts.get(pathKey([...path, 1])) ?? 0);
        if (parent !== children) {
          problem(index, record.station, 'incomplete-record', `Node ${pathKey(path) === '' ? '<root>' : pathKey(path)} accounts for ${parent} rows but children for ${children}`);
          roundOk = false;
        }
      }
    }
    if (!roundOk) return;
    const deviationsBefore = deviations.length;
    const problemsBefore = recordProblems.length;
    const merged = mergeRecords([...records.values()], width);
    const visited = new Set();
    const walk = (path, node, remainingDepth) => {
      const key = pathKey(path);
      const columns = merged.get(key);
      if (!columns) {
        problem(index, null, 'missing-node', `No station reported node ${key === '' ? '<root>' : key}`);
        return;
      }
      visited.add(key);
      const decision = decideNode(columns, remainingDepth, options);
      if (Object.hasOwn(node, 'value')) {
        if (!decision.leaf) {
          deviations.push({ round: index, path, expected: { split: decision.split }, actual: 'leaf' });
        } else {
          if (decision.count !== node.count) deviations.push({ round: index, path, expected: { count: decision.count }, actual: { count: node.count } });
          if (Math.abs(decision.value - node.value) > precision) deviations.push({ round: index, path, expected: { value: decision.value }, actual: { value: node.value } });
        }
        return;
      }
      if (decision.leaf) {
        deviations.push({ round: index, path, expected: 'leaf', actual: { split: { feature: node.feature, threshold: node.threshold, missingLeft: node.missingLeft } } });
      } else {
        const split = decision.split;
        if (split.feature !== node.feature || split.threshold !== node.threshold || split.missingLeft !== node.missingLeft) {
          deviations.push({
            round: index,
            path,
            expected: { split },
            actual: { split: { feature: node.feature, threshold: node.threshold, missingLeft: node.missingLeft } },
          });
        } else if (Math.abs(split.gain - node.gain) > precision) {
          deviations.push({ round: index, path, expected: { gain: split.gain }, actual: { gain: node.gain } });
        }
      }
      walk([...path, 0], node.left, remainingDepth - 1);
      walk([...path, 1], node.right, remainingDepth - 1);
    };
    walk([], tree, options.depth);
    for (const key of merged.keys()) {
      if (!visited.has(key)) problem(index, null, 'unexpected-node', `Records report node ${key === '' ? '<root>' : key} outside the tree`);
    }
    if (deviations.length === deviationsBefore && recordProblems.length === problemsBefore) verified.push(index);
  });
  const firstDeviation = deviations.length ? Math.min(...deviations.map((entry) => entry.round)) : null;
  return { ok: recordProblems.length === 0 && deviations.length === 0, verified, carried, recordProblems, deviations, firstDeviation };
}
