// 二值补标与可重叠计数回单约束。
//
// 模型：每个候选的补标是 0/1 变量；合格标签回单是一元约束 x=v；
// 计数回单是基数约束 sum_{c in coverage} x_c = k，多个覆盖范围允许重叠，
// 重叠约束作用于同一份补标变量。所有合法补全 = 同时满足全部有效约束的赋值。
//
// 指标口径完全复用 src/objective：gain=2^grade-1（二值标签即 0/1 增益）、
// discount=1/log2(rank+2)、idealDcg 按等级降序、ideal=0 时 NDCG=null 并跳过。

import { dcg, idealDcg } from '../objective/dcg.js';
import { candidateKey, parseCandidateKey, expandCompletion } from './protocol.js';

export class ReviewEnumerationLimit extends Error {
  constructor(limit) {
    super(`Legal completion enumeration exceeded limit ${limit}; narrow the scope or split into constraint groups`);
    this.name = 'ReviewEnumerationLimit';
    this.code = 'ENUMERATION_LIMIT';
  }
}

/**
 * 由请求与有效证据构造约束问题。
 * @param {object} request 标准化请求
 * @param {{labels:Map, counts:Array}} evidence
 * @param {string[]|null} scopeQueryIds 仅处理这些查询（分组发布）
 */
export function buildConstraintProblem(request, evidence, scopeQueryIds = null) {
  const scope = scopeQueryIds ? new Set(scopeQueryIds) : null;
  const keys = [];
  const fixed = new Map(); // key -> 0/1（请求自带合格标签 + 已接受标签回单）

  for (const query of request.queries) {
    if (scope && !scope.has(query.id)) continue;
    query.items.forEach((item) => {
      const key = candidateKey({ queryId: query.id, candidateId: item.id });
      keys.push({ key, queryId: query.id, candidateId: item.id });
      if (item.label === 0 || item.label === 1) fixed.set(key, item.label);
      const labelEvidence = evidence.labels?.get(key);
      if (labelEvidence) {
        if (fixed.has(key) && fixed.get(key) !== labelEvidence.label) {
          // 会话层的冲突检测应已隔离该回单；这里保持防御性一致。
          throw new Error(`Conflicting fixed labels for ${key}`);
        }
        fixed.set(key, labelEvidence.label);
      }
    });
  }
  const keySet = new Set(keys.map((k) => k.key));

  const constraints = [];
  for (const receipt of evidence.counts ?? []) {
    const coverageKeys = receipt.coverageKeys ?? receipt.coverage.map((ref) => candidateKey(ref));
    if (scope && coverageKeys.some((k) => !keySet.has(k))) {
      // 跨分组计数约束不进入分组内求解；发布前由分组可发布性检查拦截。
      continue;
    }
    let fixedSum = 0;
    const unknown = [];
    for (const k of coverageKeys) {
      if (fixed.has(k)) fixedSum += fixed.get(k);
      else unknown.push(k);
    }
    const residual = receipt.count - fixedSum;
    constraints.push({
      id: receipt.receiptId,
      source: receipt.source,
      requestId: receipt.requestId ?? null,
      coverageKeys: [...coverageKeys],
      unknown,
      residual,
      count: receipt.count,
    });
  }

  const freeKeys = keys.filter((k) => !fixed.has(k.key)).map((k) => k.key);
  return { keys, fixed, freeKeys, constraints };
}

/**
 * 枚举全部合法补全（带基数约束传播与剪枝）。
 * @returns {{ completions: Array<Record<string,number>>, truncated: boolean }}
 */
export function enumerateCompletions(problem, { limit = 200000 } = {}) {
  const { fixed, freeKeys, constraints } = problem;
  const assignment = new Map(fixed);
  const completions = [];
  let truncated = false;

  const propagate = (forces) => {
    for (;;) {
      let applied = false;
      for (const c of constraints) {
        let sum = 0;
        const unassigned = [];
        for (const k of c.coverageKeys) {
          if (assignment.has(k)) sum += assignment.get(k);
          else unassigned.push(k);
        }
        // assignment 已含请求/标签固定值与已分支变量，故剩余需求 = count - 已赋值和。
        const remainingNeed = c.count - sum;
        if (remainingNeed < 0 || remainingNeed > unassigned.length) return false;
        if (unassigned.length > 0 && (remainingNeed === 0 || remainingNeed === unassigned.length)) {
          const value = remainingNeed === 0 ? 0 : 1;
          for (const k of unassigned) {
            if (assignment.has(k)) {
              if (assignment.get(k) !== value) return false;
            } else {
              assignment.set(k, value);
              forces.push(k);
              applied = true;
            }
          }
        }
      }
      if (!applied) return true;
    }
  };

  const undo = (forces) => {
    for (const k of forces) assignment.delete(k);
  };

  const dfs = () => {
    if (truncated) return;
    if (completions.length >= limit) {
      truncated = true;
      return;
    }
    const forces = [];
    if (!propagate(forces)) {
      undo(forces);
      return;
    }
    const next = freeKeys.find((k) => !assignment.has(k));
    if (!next) {
      const snapshot = {};
      for (const [k, v] of assignment) snapshot[k] = v;
      completions.push(snapshot);
      undo(forces);
      return;
    }
    for (const value of [0, 1]) {
      assignment.set(next, value);
      dfs();
      assignment.delete(next);
      if (truncated) break;
    }
    undo(forces);
  };

  dfs();
  return { completions, truncated };
}

/** 是否存在至少一个合法补全（冲突检测用）：找到第一个解即返回，不受枚举上限影响。 */
export function hasSolution(problem) {
  return findFirstCompletion(problem) !== null;
}

/** 深度优先找第一个合法补全；用于回单冲突的快速可满足性判定。 */
export function findFirstCompletion(problem) {
  const { fixed, freeKeys, constraints } = problem;
  const assignment = new Map(fixed);

  const propagate = (forces) => {
    for (;;) {
      let applied = false;
      for (const c of constraints) {
        let sum = 0;
        const unassigned = [];
        for (const k of c.coverageKeys) {
          if (assignment.has(k)) sum += assignment.get(k);
          else unassigned.push(k);
        }
        const remainingNeed = c.count - sum;
        if (remainingNeed < 0 || remainingNeed > unassigned.length) return false;
        if (unassigned.length > 0 && (remainingNeed === 0 || remainingNeed === unassigned.length)) {
          const value = remainingNeed === 0 ? 0 : 1;
          for (const k of unassigned) {
            if (assignment.has(k)) {
              if (assignment.get(k) !== value) return false;
            } else {
              assignment.set(k, value);
              forces.push(k);
              applied = true;
            }
          }
        }
      }
      if (!applied) return true;
    }
  };
  const undo = (forces) => {
    for (const k of forces) assignment.delete(k);
  };

  let found = null;
  const dfs = () => {
    if (found) return;
    const forces = [];
    if (!propagate(forces)) {
      undo(forces);
      return;
    }
    const next = freeKeys.find((k) => !assignment.has(k));
    if (!next) {
      found = Object.fromEntries(assignment);
      undo(forces);
      return;
    }
    for (const value of [0, 1]) {
      assignment.set(next, value);
      dfs();
      assignment.delete(next);
      if (found) break;
    }
    undo(forces);
  };
  dfs();
  return found;
}

/**
 * 评估单个补全下的双榜 NDCG 与整批新旧差。
 * 两套榜单使用同一份补全标签、同一 cutoff 与同一折损口径。
 */
export function evaluateCompletion(completion, request, rankingsByQuery, cutoff) {
  const rows = [];
  const skippedQueryIds = [];
  let anyRankingMissing = false;

  for (const query of request.queries) {
    const ranking = rankingsByQuery.get(query.id);
    if (!ranking || !ranking.determined) {
      anyRankingMissing = true;
      continue;
    }
    const grades = query.items.map((item) => {
      const key = candidateKey({ queryId: query.id, candidateId: item.id });
      // 枚举补全包含固定标签；直接调用方也可能只传自由变量赋值，
      // 此时回退到请求/证据中的合格固定标签。
      const v = Object.hasOwn(completion, key) ? completion[key] : item.label;
      if (v !== 0 && v !== 1) throw new Error(`Completion missing label for ${query.id}/${item.id}`);
      return v;
    });
    const ideal = idealDcg(grades, cutoff);
    if (ideal === 0) {
      // 既有跳过语义：理想增益为零（该查询补全后全零）的查询不产生 NDCG。
      skippedQueryIds.push(query.id);
      continue;
    }
    const positionById = new Map(query.items.map((item, i) => [item.id, i]));
    const orderNew = ranking.orderIds.new.map((id) => positionById.get(id));
    const orderOld = ranking.orderIds.old.map((id) => positionById.get(id));
    const dcgNew = dcg(orderNew, grades, cutoff);
    const dcgOld = dcg(orderOld, grades, cutoff);
    const ndcgNew = dcgNew / ideal;
    const ndcgOld = dcgOld / ideal;
    rows.push({
      queryId: query.id,
      ideal,
      dcgNew,
      dcgOld,
      ndcgNew,
      ndcgOld,
      delta: ndcgNew - ndcgOld,
    });
  }

  if (anyRankingMissing) {
    return { valid: false, rankingReady: false, delta: null, rows, skippedQueryIds };
  }
  if (rows.length === 0) {
    // 完整补标后整批仍无有效指标（所有查询理想增益均为零）。
    return { valid: false, rankingReady: true, metricAvailable: false, delta: null, rows: [], skippedQueryIds };
  }
  // 与 compareRankers 的 meanChange 同口径：同一有效查询集合上的查询级差平均。
  const delta = rows.reduce((sum, row) => sum + row.delta, 0) / rows.length;
  return { valid: true, rankingReady: true, metricAvailable: true, delta, rows, skippedQueryIds };
}

function completionWitness(completion, evaluation) {
  return { labels: expandCompletion(completion), completion, evaluation };
}

/**
 * 枚举全部合法补全并汇总整批新旧差的可达范围、分类计数与可核对见证。
 * threshold 给出时同时按 delta >= threshold 分类 pass/fail，无有效指标记 invalid。
 */
export function analyzeCompletions(request, evidence, rankings, {
  scopeQueryIds = null,
  cutoff = request.cutoff,
  threshold = request.threshold,
  maxCompletions = 200000,
} = {}) {
  const scopedRequest = scopeQueryIds
    ? { ...request, queries: request.queries.filter((q) => scopeQueryIds.includes(q.id)) }
    : request;
  const allReady = scopedRequest.queries.every((q) => rankings.get(q.id)?.determined);
  if (!allReady) {
    return { ready: false, completionCount: 0 };
  }

  const problem = buildConstraintProblem(scopedRequest, evidence, scopeQueryIds);
  const { completions, truncated } = enumerateCompletions(problem, { limit: maxCompletions });
  if (truncated) throw new ReviewEnumerationLimit(maxCompletions);

  const evaluations = completions.map((completion) => ({
    completion,
    result: evaluateCompletion(completion, scopedRequest, rankings, cutoff),
  }));

  const valid = evaluations.filter((e) => e.result.valid);
  const invalid = evaluations.filter((e) => !e.result.valid);

  let minEntry = null;
  let maxEntry = null;
  const perQueryRange = new Map();
  for (const entry of valid) {
    const { result } = entry;
    for (const row of result.rows) {
      const cur = perQueryRange.get(row.queryId) ?? { queryId: row.queryId, deltaMin: Infinity, deltaMax: -Infinity };
      cur.deltaMin = Math.min(cur.deltaMin, row.delta);
      cur.deltaMax = Math.max(cur.deltaMax, row.delta);
      perQueryRange.set(row.queryId, cur);
    }
    if (!minEntry || result.delta < minEntry.result.delta) minEntry = entry;
    if (!maxEntry || result.delta > maxEntry.result.delta) maxEntry = entry;
  }

  const classCounts = { pass: 0, fail: 0, invalid: invalid.length };
  const witnesses = { pass: null, fail: null, invalid: null, min: null, max: null };
  for (const entry of evaluations) {
    const cls = classify(entry.result, threshold);
    if (cls === 'pass') {
      classCounts.pass += 1;
      if (!witnesses.pass) witnesses.pass = completionWitness(entry.completion, publicEvaluation(entry.result));
    } else if (cls === 'fail') {
      classCounts.fail += 1;
      if (!witnesses.fail) witnesses.fail = completionWitness(entry.completion, publicEvaluation(entry.result));
    } else if (!entry.result.valid && !witnesses.invalid) {
      witnesses.invalid = completionWitness(entry.completion, publicEvaluation(entry.result));
    }
  }
  if (minEntry) witnesses.min = completionWitness(minEntry.completion, publicEvaluation(minEntry.result));
  if (maxEntry) witnesses.max = completionWitness(maxEntry.completion, publicEvaluation(maxEntry.result));

  return {
    ready: true,
    cutoff,
    threshold: threshold ?? null,
    completionCount: completions.length,
    validCompletionCount: valid.length,
    invalidCompletionCount: invalid.length,
    deltaMin: minEntry ? minEntry.result.delta : null,
    deltaMax: maxEntry ? maxEntry.result.delta : null,
    perQueryRange: [...perQueryRange.values()].map((r) => ({
      queryId: r.queryId,
      deltaMin: r.deltaMin === Infinity ? null : r.deltaMin,
      deltaMax: r.deltaMax === -Infinity ? null : r.deltaMax,
    })),
    classCounts,
    witnesses,
    // 供探针搜索复用的内部数据（不直接序列化大对象时由会话裁剪）。
    _evaluations: evaluations,
  };
}

function publicEvaluation(result) {
  return {
    valid: result.valid,
    delta: result.delta,
    skippedQueryIds: result.skippedQueryIds,
    rows: result.rows.map((r) => ({ ...r })),
  };
}

export function classify(result, threshold) {
  if (!result.valid) return 'invalid';
  if (threshold === undefined || threshold === null) return 'range';
  return result.delta >= threshold ? 'pass' : 'fail';
}

/** 把见证压缩成可 JSON 序列化的核对结构。 */
export function witnessToJSON(witness) {
  if (!witness) return null;
  return { labels: witness.labels, delta: witness.evaluation.delta, evaluation: witness.evaluation };
}

export { parseCandidateKey };
