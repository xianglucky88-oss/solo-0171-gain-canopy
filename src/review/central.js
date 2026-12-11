// 与“按相同证据集中处理”的一致性核对。
// 集中路径使用完整特征行直接调用既有 ensembleScore / rankedIndices，
// 以及既有 metric/evaluate 的 NDCG 口径；分布式回单路径必须与之逐项一致。

import { ensembleScore } from '../boost/score.js';
import { rankedIndices } from '../objective/order.js';
import { evaluateScores } from '../metric/evaluate.js';
import { validateReviewRequest, keyOf } from './protocol.js';
import { evaluateReview } from './session.js';

/** 用完整特征行计算双模型分数与榜单（集中参照）。 */
export function centralDualRanking(requestInput, rawTable) {
  const request = validateReviewRequest(requestInput);
  return request.queries.map((query) => {
    const featuresByItem = query.items.map((item) => {
      const key = keyOf(query.id, item.id);
      const row = rawTable instanceof Map ? rawTable.get(key) : rawTable[key];
      if (!row) throw new Error(`central scoring missing raw row ${key}`);
      return request.schema.map((name) => (Object.hasOwn(row, name) ? row[name] : null));
    });
    const scoresNew = featuresByItem.map((f) => ensembleScore(request.models.new.trees, request.models.new.rate, f));
    const scoresOld = featuresByItem.map((f) => ensembleScore(request.models.old.trees, request.models.old.rate, f));
    const orderNew = rankedIndices(scoresNew);
    const orderOld = rankedIndices(scoresOld);
    return {
      queryId: query.id,
      scoresNew,
      scoresOld,
      orderIdsNew: orderNew.map((i) => query.items[i].id),
      orderIdsOld: orderOld.map((i) => query.items[i].id),
    };
  });
}

function maxAbsDiff(a, b) {
  let m = 0;
  for (let i = 0; i < a.length; i += 1) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}

/**
 * 核对回单驱动报告与集中完整特征行结果：逐候选分数、逐模型榜单次序。
 * 返回结构化比对结果；allMatch 为真表示候选身份/得分/榜单完全一致。
 */
export function verifyRoutingConsistency(requestInput, evidenceOrReceipts, rawTable, options = {}) {
  const request = validateReviewRequest(requestInput);
  const report = evaluateReview(request, evidenceOrReceipts, { includeProbes: false, ...options });
  const central = centralDualRanking(request, rawTable);
  const byId = new Map(central.map((c) => [c.queryId, c]));
  const checks = [];
  let allMatch = report.stage === 'rankings-determined';

  for (const qid of report.queryIds) {
    const c = byId.get(qid);
    const r = report.rankings[qid];
    if (!c || !r) {
      allMatch = false;
      checks.push({ queryId: qid, match: false, reason: 'missing comparison side' });
      continue;
    }
    const diffNew = maxAbsDiff(r.scores.new, c.scoresNew);
    const diffOld = maxAbsDiff(r.scores.old, c.scoresOld);
    const rankingNewMatch = JSON.stringify(r.orderIds.new) === JSON.stringify(c.orderIdsNew);
    const rankingOldMatch = JSON.stringify(r.orderIds.old) === JSON.stringify(c.orderIdsOld);
    const match = diffNew <= 1e-9 && diffOld <= 1e-9 && rankingNewMatch && rankingOldMatch;
    if (!match) allMatch = false;
    checks.push({
      queryId: qid,
      match,
      maxAbsScoreDiffNew: diffNew,
      maxAbsScoreDiffOld: diffOld,
      rankingNewMatch,
      rankingOldMatch,
      distributedOrderNew: r.orderIds.new,
      centralOrderNew: c.orderIdsNew,
      distributedOrderOld: r.orderIds.old,
      centralOrderOld: c.orderIdsOld,
    });
  }
  return { allMatch, checks, report };
}

/**
 * 用一份确定的完整补标，按既有 evaluateRanking/evaluateScores 口径集中计算
 * 双榜 NDCG 与整批差，供与分布式分析中的同一补全见证对账。
 *
 * @param completion 普通对象/Map：candidateKey -> 0|1
 */
export function centralCompletionComparison(requestInput, completion, rawTable) {
  const request = validateReviewRequest(requestInput);
  const keyToGrade = new Map();
  const entries = completion instanceof Map ? completion.entries() : Object.entries(completion);
  for (const [key, grade] of entries) keyToGrade.set(key, grade);

  const groups = request.queries.map((query) => ({
    id: query.id,
    items: query.items.map((item) => ({
      id: item.id,
      grade: keyToGrade.get(keyOf(query.id, item.id)) ?? item.label,
    })),
  }));

  const scoreArrays = (model) => request.queries.map((query) => {
    const rows = query.items.map((item) => {
      if (!rawTable) {
        // 无原始特征表时无法集中求分；调用方应传入 rawTable。
        throw new Error('centralCompletionComparison requires rawTable for scoring');
      }
      const key = keyOf(query.id, item.id);
      const row = rawTable instanceof Map ? rawTable.get(key) : rawTable[key];
      return request.schema.map((name) => (Object.hasOwn(row, name) ? row[name] : null));
    });
    return rows.map((features) => ensembleScore(model.trees, model.rate, features));
  });

  const scoresNew = scoreArrays(request.models.new);
  const scoresOld = scoreArrays(request.models.old);
  const evalNew = evaluateScores(groups, scoresNew, request.cutoff);
  const evalOld = evaluateScores(groups, scoresOld, request.cutoff);
  const byQuery = evalNew.groups.map((row, i) => ({
    queryId: row.id,
    ndcgNew: row.ndcg,
    ndcgOld: evalOld.groups[i].ndcg,
    delta: row.ndcg === null || evalOld.groups[i].ndcg === null ? null : row.ndcg - evalOld.groups[i].ndcg,
  }));
  const valid = byQuery.filter((r) => r.delta !== null);
  return {
    byQuery,
    meanNew: evalNew.mean,
    meanOld: evalOld.mean,
    meanChange: valid.length ? valid.reduce((s, r) => s + r.delta, 0) / valid.length : null,
    included: valid.length,
  };
}
