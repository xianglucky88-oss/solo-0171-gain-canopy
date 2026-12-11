import { trainRanking } from '../serve/model.js';
import { trainingOptions } from '../data/options.js';
import { evaluateScores } from '../metric/evaluate.js';
import { rankedIndices } from '../objective/order.js';
import { treeResponse } from '../tree/infer.js';
import { canonical } from './canonical.js';
import { resetScores, advanceScores, exchangeLambdas, scoreCommitment } from './state.js';
import { rowTreeContributions, nodesRecord } from './aggregate.js';

function metricEqual(actual, expected, precision) {
  if (actual === null || expected === null) return actual === expected;
  return Math.abs(actual - expected) <= precision;
}

function compareTrees(actual, expected, precision, path = []) {
  const actualLeaf = Object.hasOwn(actual, 'value');
  const expectedLeaf = Object.hasOwn(expected, 'value');
  if (actualLeaf !== expectedLeaf) return { path, expected: expectedLeaf ? 'leaf' : 'split', actual: actualLeaf ? 'leaf' : 'split' };
  if (actualLeaf) {
    if (actual.count !== expected.count) return { path, expected: { count: expected.count }, actual: { count: actual.count } };
    if (Math.abs(actual.value - expected.value) > precision) return { path, expected: { value: expected.value }, actual: { value: actual.value } };
    return null;
  }
  if (actual.feature !== expected.feature || actual.threshold !== expected.threshold || actual.missingLeft !== expected.missingLeft) {
    return {
      path,
      expected: { feature: expected.feature, threshold: expected.threshold, missingLeft: expected.missingLeft },
      actual: { feature: actual.feature, threshold: actual.threshold, missingLeft: actual.missingLeft },
    };
  }
  if (Math.abs(actual.gain - expected.gain) > precision) return { path, expected: { gain: expected.gain }, actual: { gain: actual.gain } };
  return compareTrees(actual.left, expected.left, precision, [...path, 0]) ?? compareTrees(actual.right, expected.right, precision, [...path, 1]);
}

// 数据层核对（复核方可持原始数据）：以相同配置、同一份原始查询及候选顺序的集中训练为准，
// 逐轮比对结构（精确）、分量得分与指标（按声明精度）、榜位（精确），
// 并从原始数据重算每站每轮的回传记录内容与分值承诺，验证上报日志属实。
export function verifyFederatedTraining(result, deployment, config, { precision = 1e-9 } = {}) {
  if (!result || !Array.isArray(result.trees) || !Array.isArray(result.schema)) throw new TypeError('Expected a federated training result');
  if (!deployment || !Array.isArray(deployment.stations) || !Array.isArray(deployment.groups)) throw new TypeError('Expected a federated deployment');
  if (!Number.isFinite(precision) || precision <= 0) throw new RangeError('Invalid precision');
  const options = trainingOptions(config);
  const width = result.schema.length;
  const reference = trainRanking(deployment.groups, result.schema, config);
  if (reference.trees.length !== result.trees.length) throw new RangeError('Configured rounds do not match the federated result');
  const log = result.log ?? null;
  // 重放分站侧：分值承诺与记录内容须与原始数据重算结果一致。
  resetScores(deployment);
  for (let round = 0; round < result.trees.length; round++) {
    const roundLog = log?.rounds?.[round];
    if (roundLog && Array.isArray(roundLog.records)) {
      exchangeLambdas(deployment, options.cutoff);
      for (const record of roundLog.records) {
        if (typeof record !== 'object' || record === null || 'error' in record || typeof record.station !== 'string') continue;
        const station = deployment.stations.find((candidate) => candidate.id === record.station);
        if (!station) continue;
        if (record.scores !== scoreCommitment(station)) return { ok: false, kind: 'score-commitment', round, station: record.station };
        if (!Array.isArray(record.nodes)) continue;
        const expected = nodesRecord(rowTreeContributions(station, result.trees[round], width));
        if (canonical(record.nodes) !== canonical(expected)) return { ok: false, kind: 'record-content', round, station: record.station };
      }
    }
    advanceScores(deployment, result.trees[round], options.rate);
  }
  // 与集中训练逐轮对照。
  const groups = deployment.groups;
  const zeros = () => groups.map((query) => query.items.map(() => 0));
  const federated = zeros();
  const centralized = zeros();
  const compareState = (round) => {
    const ranks = [];
    for (let q = 0; q < groups.length; q++) {
      const federatedOrder = rankedIndices(federated[q]);
      if (canonical(federatedOrder) !== canonical(rankedIndices(centralized[q]))) {
        return { failure: { ok: false, kind: 'ranks', round, query: groups[q].id } };
      }
      ranks.push({ id: groups[q].id, order: federatedOrder.map((index) => groups[q].items[index].id) });
      for (let i = 0; i < federated[q].length; i++) {
        if (Math.abs(federated[q][i] - centralized[q][i]) > precision) {
          return { failure: { ok: false, kind: 'scores', round, query: groups[q].id, candidate: groups[q].items[i].id } };
        }
      }
    }
    const federatedMetrics = evaluateScores(groups, federated, options.cutoff);
    const centralizedMetrics = evaluateScores(groups, centralized, options.cutoff);
    for (let q = 0; q < groups.length; q++) {
      if (!metricEqual(federatedMetrics.groups[q].ndcg, centralizedMetrics.groups[q].ndcg, precision)) {
        return { failure: { ok: false, kind: 'metrics', round, query: groups[q].id } };
      }
    }
    if (!metricEqual(federatedMetrics.mean, centralizedMetrics.mean, precision)) return { failure: { ok: false, kind: 'metrics', round } };
    return { metrics: federatedMetrics, ranks };
  };
  const initial = compareState(-1);
  if (initial.failure) return initial.failure;
  const states = [initial];
  for (let round = 0; round < result.trees.length; round++) {
    const structure = compareTrees(result.trees[round], reference.trees[round], precision);
    if (structure) return { ok: false, kind: 'structure', round, ...structure };
    for (let q = 0; q < groups.length; q++) {
      for (let i = 0; i < federated[q].length; i++) {
        federated[q][i] += options.rate * treeResponse(result.trees[round], groups[q].items[i].features);
        centralized[q][i] += options.rate * treeResponse(reference.trees[round], groups[q].items[i].features);
      }
    }
    const state = compareState(round);
    if (state.failure) return state.failure;
    states.push(state);
  }
  // 上报日志属实性：progress、各轮指标与榜位须与树的重算结果一致。
  if (!Array.isArray(result.progress) || result.progress.length !== states.length) {
    return { ok: false, kind: 'reported', round: null, detail: 'progress length' };
  }
  for (let index = 0; index < states.length; index++) {
    if (!metricEqual(result.progress[index], states[index].metrics.mean, precision)) {
      return { ok: false, kind: 'reported', round: index - 1, detail: 'progress' };
    }
  }
  if (log) {
    for (let round = 0; round < result.trees.length; round++) {
      const roundLog = log.rounds?.[round];
      if (!roundLog) return { ok: false, kind: 'reported', round, detail: 'missing round' };
      if (roundLog.metrics) {
        if (!metricEqual(roundLog.metrics.mean, states[round + 1].metrics.mean, precision)) {
          return { ok: false, kind: 'reported', round, detail: 'metrics' };
        }
        const reportedGroups = roundLog.metrics.groups;
        if (Array.isArray(reportedGroups)) {
          for (let q = 0; q < states[round + 1].metrics.groups.length; q++) {
            if (!metricEqual(reportedGroups[q]?.ndcg, states[round + 1].metrics.groups[q].ndcg, precision)) {
              return { ok: false, kind: 'reported', round, detail: 'metrics' };
            }
          }
        }
      }
      if (roundLog.ranks && canonical(roundLog.ranks) !== canonical(states[round + 1].ranks)) {
        return { ok: false, kind: 'reported', round, detail: 'ranks' };
      }
    }
  }
  return { ok: true, rounds: result.trees.length };
}
