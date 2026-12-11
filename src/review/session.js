// 评审会话与证据归约器。
//
// 设计原则：评估是 (请求, 有效证据) 的纯函数；会话只负责回单入库、冲突隔离、
// 版本与迁移台账。因此同一批证据无论集中处理还是分组独立处理，
// 候选身份、逐模型得分、合格补标与评审状态完全一致。

import { createHash } from 'node:crypto';
import {
  validateReviewRequest,
  candidateKey,
  parseCandidateKey,
  expandReceipts,
  ReviewProtocolError,
} from './protocol.js';
import { evaluateAllRankings } from './routing.js';
import {
  buildConstraintProblem,
  hasSolution,
  analyzeCompletions,
  ReviewEnumerationLimit,
} from './labels.js';
import { decideAnalysis, findDecisiveProbes, buildAdvice } from './decide.js';

export class ReviewReceiptError extends ReviewProtocolError {}
export class ReviewGroupBlocked extends ReviewProtocolError {
  constructor(group) {
    super('GROUP_NOT_PUBLISHABLE', `Group ${group.id} is not publishable: ${group.blockers.map((b) => b.code).join(', ')}`);
    this.group = group;
  }
}

/** 键排序的稳定 JSON 序列化，用于指纹与可核对输出。 */
export function stableStringify(value) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = sort(v[k]);
      return out;
    }
    return v;
  };
  return JSON.stringify(sort(value));
}

export function fingerprint(value) {
  return createHash('sha256').update(stableStringify(value), 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// 回单标准化与证据索引
// ---------------------------------------------------------------------------

function requireNonEmptyString(value, field, receiptId) {
  if (typeof value !== 'string' || !value) {
    throw new ReviewReceiptError('BAD_RECEIPT', `Receipt ${receiptId ?? ''} field ${field} must be a non-empty string`);
  }
}

/** 校验并标准化一张原子回单。 */
export function normalizeReceipt(request, raw) {
  if (!raw || typeof raw !== 'object') throw new ReviewReceiptError('BAD_RECEIPT', 'Receipt must be an object');
  requireNonEmptyString(raw.receiptId, 'receiptId');
  requireNonEmptyString(raw.source, 'source');
  const receipt = { ...raw };

  if (receipt.type === 'feature') {
    if (typeof receipt.queryId !== 'string' || typeof receipt.candidateId !== 'string') {
      throw new ReviewReceiptError('BAD_RECEIPT', `feature receipt ${receipt.receiptId} needs queryId/candidateId`);
    }
    const query = request.queries.find((q) => q.id === receipt.queryId);
    if (!query || !query.items.some((i) => i.id === receipt.candidateId)) {
      throw new ReviewReceiptError('BAD_RECEIPT', `feature receipt ${receipt.receiptId} references unknown candidate`);
    }
    if (!receipt.features || typeof receipt.features !== 'object') {
      throw new ReviewReceiptError('BAD_RECEIPT', `feature receipt ${receipt.receiptId} needs features map`);
    }
    for (const [fname, ev] of Object.entries(receipt.features)) {
      if (!request.schema.includes(fname)) {
        throw new ReviewReceiptError('BAD_RECEIPT', `feature receipt ${receipt.receiptId} uses unknown feature ${fname}`);
      }
      if (!ev || typeof ev !== 'object') throw new ReviewReceiptError('BAD_RECEIPT', `feature evidence ${fname} malformed`);
      if (ev.state === 'missing') continue;
      if (ev.state === 'routed') {
        if (!ev.verdicts || typeof ev.verdicts !== 'object') {
          throw new ReviewReceiptError('BAD_RECEIPT', `feature evidence ${fname} needs verdicts`);
        }
        for (const [nodeKey, verdict] of Object.entries(ev.verdicts)) {
          if (verdict !== 'left' && verdict !== 'right') {
            throw new ReviewReceiptError('BAD_RECEIPT', `bad verdict ${nodeKey}=${verdict} in ${receipt.receiptId}`);
          }
        }
        continue;
      }
      throw new ReviewReceiptError('BAD_RECEIPT', `feature evidence ${fname}.state must be missing|routed`);
    }
    return receipt;
  }

  if (receipt.type === 'label') {
    if (receipt.label !== 0 && receipt.label !== 1) {
      throw new ReviewReceiptError('BAD_RECEIPT', `label receipt ${receipt.receiptId} label must be 0 or 1`);
    }
    const query = request.queries.find((q) => q.id === receipt.queryId);
    if (!query || !query.items.some((i) => i.id === receipt.candidateId)) {
      throw new ReviewReceiptError('BAD_RECEIPT', `label receipt ${receipt.receiptId} references unknown candidate`);
    }
    return receipt;
  }

  if (receipt.type === 'count') {
    if (!Number.isInteger(receipt.count) || receipt.count < 0) {
      throw new ReviewReceiptError('BAD_RECEIPT', `count receipt ${receipt.receiptId} count must be a non-negative integer`);
    }
    if (!Array.isArray(receipt.coverage) || !receipt.coverage.length) {
      throw new ReviewReceiptError('BAD_RECEIPT', `count receipt ${receipt.receiptId} needs non-empty coverage`);
    }
    const coverageKeys = [];
    const seen = new Set();
    for (const ref of receipt.coverage) {
      if (!ref || typeof ref.queryId !== 'string' || typeof ref.candidateId !== 'string') {
        throw new ReviewReceiptError('BAD_RECEIPT', `count receipt ${receipt.receiptId} bad coverage member`);
      }
      const query = request.queries.find((q) => q.id === ref.queryId);
      if (!query || !query.items.some((i) => i.id === ref.candidateId)) {
        throw new ReviewReceiptError('BAD_RECEIPT', `count receipt ${receipt.receiptId} coverage references unknown candidate`);
      }
      const key = candidateKey(ref);
      if (seen.has(key)) throw new ReviewReceiptError('BAD_RECEIPT', `count receipt ${receipt.receiptId} duplicate coverage member`);
      seen.add(key);
      coverageKeys.push(key);
    }
    if (receipt.count > coverageKeys.length) {
      throw new ReviewReceiptError('BAD_RECEIPT', `count receipt ${receipt.receiptId} count ${receipt.count} exceeds coverage ${coverageKeys.length}`);
    }
    receipt.coverageKeys = coverageKeys;
    return receipt;
  }

  throw new ReviewReceiptError('BAD_RECEIPT', `Unknown receipt type: ${String(receipt.type)}`);
}

class FeatureEvidenceConflict extends Error {
  constructor(detail) {
    super('feature evidence conflict');
    this.code = 'FEATURE_CONFLICT';
    this.detail = detail;
  }
}

function mergeFeatureEvidence(existing, incoming, context) {
  if (existing.state === 'missing' && incoming.state === 'missing') return existing;
  if (existing.state === 'routed' && incoming.state === 'routed') {
    const verdicts = { ...existing.verdicts };
    for (const [nodeKey, verdict] of Object.entries(incoming.verdicts)) {
      if (Object.hasOwn(verdicts, nodeKey) && verdicts[nodeKey] !== verdict) {
        throw new FeatureEvidenceConflict({
          kind: 'feature-evidence',
          feature: context.feature,
          key: context.key,
          nodeKey,
          existingVerdict: verdicts[nodeKey],
          incomingVerdict: verdict,
          existingReceiptId: context.existingReceiptId,
          existingSource: context.existingSource,
          incomingReceiptId: context.incomingReceiptId,
          incomingSource: context.incomingSource,
        });
      }
      verdicts[nodeKey] = verdict;
    }
    return { state: 'routed', verdicts };
  }
  throw new FeatureEvidenceConflict({
    kind: 'feature-evidence',
    feature: context.feature,
    key: context.key,
    existingState: existing.state,
    incomingState: incoming.state,
    existingReceiptId: context.existingReceiptId,
    existingSource: context.existingSource,
    incomingReceiptId: context.incomingReceiptId,
    incomingSource: context.incomingSource,
  });
}

/** 把一组已标准化回单索引为证据结构（不做冲突隔离，冲突回单不会进入有效集）。 */
export function indexReceipts(request, receipts) {
  const evidence = { feature: new Map(), labels: new Map(), counts: [] };
  const receiptById = new Map(receipts.map((r) => [r.receiptId, r]));
  for (const receipt of receipts) {
    if (receipt.type === 'feature') {
      const key = candidateKey({ queryId: receipt.queryId, candidateId: receipt.candidateId });
      let map = evidence.feature.get(key);
      if (!map) {
        map = new Map();
        evidence.feature.set(key, map);
      }
      for (const [fname, ev] of Object.entries(receipt.features)) {
        const existing = map.get(fname);
        if (!existing) {
          map.set(fname, ev);
        } else {
          map.set(fname, mergeFeatureEvidence(existing, ev, {
            feature: fname,
            key,
            existingReceiptId: findFeatureReceiptId(receipts, key, fname, receipt.receiptId),
            existingSource: findFeatureSource(receipts, key, fname, receipt.receiptId),
            incomingReceiptId: receipt.receiptId,
            incomingSource: receipt.source,
          }));
        }
      }
    } else if (receipt.type === 'label') {
      const key = candidateKey({ queryId: receipt.queryId, candidateId: receipt.candidateId });
      const prior = evidence.labels.get(key);
      if (prior && prior.label !== receipt.label) {
        throw new FeatureEvidenceConflict({
          kind: 'label-conflict',
          key,
          existingReceiptId: prior.receiptId,
          existingSource: prior.source,
          incomingReceiptId: receipt.receiptId,
          incomingSource: receipt.source,
        });
      }
      evidence.labels.set(key, { label: receipt.label, source: receipt.source, receiptId: receipt.receiptId });
    } else if (receipt.type === 'count') {
      evidence.counts.push(receipt);
    }
  }
  return evidence;
}

function findFeatureReceiptId(receipts, key, fname, excludeId) {
  for (const r of receipts) {
    if (r.type !== 'feature' || r.receiptId === excludeId) continue;
    const rk = candidateKey({ queryId: r.queryId, candidateId: r.candidateId });
    if (rk === key && Object.hasOwn(r.features ?? {}, fname)) return r.receiptId;
  }
  return null;
}
function findFeatureSource(receipts, key, fname, excludeId) {
  const id = findFeatureReceiptId(receipts, key, fname, excludeId);
  return receipts.find((r) => r.receiptId === id)?.source ?? null;
}

/** 约束集是否存在合法补全。 */
function evidenceSatisfiable(request, evidence) {
  return hasSolution(buildConstraintProblem(request, evidence));
}

/**
 * 定位导致不可满足的既有回单来源。
 * 采用删除式最小不可满足核（MUS）提取：逐个把既有约束回单从候选核中移除，
 * 若移除后（连同新来的回单）仍不可满足，则它不是矛盾必需方，剔除；
 * 最终保留的是“缺任何一张都会恢复合法”的矛盾核，逐一给出冲突来源。
 */
function locateConstraintConflicts(request, candidateReceipts, incoming) {
  const featureReceipts = candidateReceipts.filter((r) => r.type === 'feature');
  const core = candidateReceipts
    .filter((r) => (r.type === 'label' || r.type === 'count') && r.receiptId !== incoming.receiptId)
    .map((r) => ({ ...r }));

  const isSat = (constraintReceipts) => {
    try {
      const evidence = indexReceipts(request, [...featureReceipts, incoming, ...constraintReceipts]);
      return evidenceSatisfiable(request, evidence);
    } catch {
      return false;
    }
  };

  for (let i = 0; i < core.length; i += 1) {
    const trial = core.filter((_, j) => j !== i);
    if (!isSat(trial)) {
      // 移除该回单后矛盾依旧 => 它不属于最小矛盾核。
      core.splice(i, 1);
      i -= 1;
    }
  }

  const conflicting = core.map((r) => ({ receiptId: r.receiptId, source: r.source, type: r.type }));
  let fixedLabelConflict = false;
  if (incoming.type === 'label') {
    const query = request.queries.find((q) => q.id === incoming.queryId);
    const item = query?.items.find((i) => i.id === incoming.candidateId);
    if (item && (item.label === 0 || item.label === 1) && item.label !== incoming.label) {
      fixedLabelConflict = true;
    }
  }
  return { conflicting, fixedLabelConflict };
}

// ---------------------------------------------------------------------------
// 分组推导与可发布性
// ---------------------------------------------------------------------------

export function deriveGroups(request, evidence, rankingsResult = null) {
  const rankings = rankingsResult ?? evaluateAllRankings(request, evidence);
  const qids = request.queries.map((q) => q.id);
  const orderIndex = new Map(qids.map((id, i) => [id, i]));

  const pendingSlotsFor = (querySet) => (request.countRequests ?? []).filter((slot) => {
    if (!slot.coverage.some((ref) => querySet.has(ref.queryId))) return false;
    const answered = (evidence.counts ?? []).some((c) => c.requestId === slot.id);
    return !answered;
  });

  const crossingFor = (querySet) => (evidence.counts ?? []).filter((c) => {
    const inside = c.coverageKeys.some((k) => querySet.has(parseKeyQuery(k)));
    const outside = c.coverageKeys.some((k) => !querySet.has(parseKeyQuery(k)));
    return inside && outside;
  });

  const describe = (id, kind, queryIds) => {
    const set = new Set(queryIds);
    const featureComplete = queryIds.every((qid) => rankings.rankings.get(qid)?.determined);
    const crossing = crossingFor(set).map((c) => ({ receiptId: c.receiptId, source: c.source }));
    const pendingCountRequests = pendingSlotsFor(set).map((s) => ({ id: s.id, source: s.source }));
    const blockers = [];
    if (!featureComplete) {
      blockers.push({ code: 'FEATURES_PENDING', queryIds: queryIds.filter((qid) => !rankings.rankings.get(qid)?.determined) });
    }
    if (crossing.length) blockers.push({ code: 'CROSS_GROUP_COUNT_CONSTRAINT', constraints: crossing });
    if (pendingCountRequests.length) blockers.push({ code: 'COUNT_RECEIPTS_PENDING', countRequests: pendingCountRequests });
    return {
      id,
      kind,
      queryIds: [...queryIds].sort((a, b) => orderIndex.get(a) - orderIndex.get(b)),
      featureComplete,
      crossingCountConstraints: crossing,
      pendingCountRequests,
      publishable: blockers.length === 0,
      blockers,
    };
  };

  if (request.groups.length) {
    return request.groups.map((g) => describe(g.id, 'declared', g.queryIds));
  }

  // 由计数回单覆盖超图的连通分量得到最大独立发布组。
  const parent = new Map(qids.map((id) => [id, id]));
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  for (const c of evidence.counts ?? []) {
    const qs = [...new Set(c.coverageKeys.map(parseKeyQuery))];
    for (let i = 1; i < qs.length; i += 1) union(qs[0], qs[i]);
  }
  const components = new Map();
  for (const qid of qids) {
    const root = find(qid);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push(qid);
  }
  const groups = [...components.values()]
    .sort((a, b) => orderIndex.get(a[0]) - orderIndex.get(b[0]))
    .map((queryIds, i) => describe(`group-${i + 1}`, 'count-component', queryIds));
  return groups;
}

function parseKeyQuery(key) {
  return JSON.parse(key)[0];
}

// ---------------------------------------------------------------------------
// 纯评估
// ---------------------------------------------------------------------------

function publicFeatureStatus(ranking) {
  return {
    queryId: ranking.queryId,
    determined: ranking.determined,
    unresolved: ranking.unresolved,
    candidates: ranking.candidates.map((c) => ({
      queryId: c.queryId,
      candidateId: c.candidateId,
      new: c.new,
      old: c.old,
      pending: c.pending,
    })),
  };
}

function publicRankings(ranking) {
  if (!ranking.determined) return null;
  return {
    scores: ranking.scores,
    orderIds: ranking.orderIds,
    topK: ranking.topK,
    ranking: ranking.ranking,
  };
}

/**
 * 纯函数评估：同一 (request, evidence) 必然得到同一报告。
 * evidenceOrReceipts 可为会话证据对象或已接受回单数组。
 */
export function evaluateReview(requestInput, evidenceOrReceipts, options = {}) {
  const request = validateReviewRequest(requestInput);
  const scopeQueryIds = options.scopeQueryIds ?? null;
  const threshold = options.threshold ?? request.threshold;
  const includeProbes = options.includeProbes !== false;
  const maxCompletions = options.maxCompletions ?? 200000;

  let evidence;
  if (Array.isArray(evidenceOrReceipts)) {
    evidence = indexReceipts(request, evidenceOrReceipts.map((r) => normalizeReceipt(request, r)));
  } else if (evidenceOrReceipts && evidenceOrReceipts.feature instanceof Map) {
    evidence = evidenceOrReceipts;
  } else {
    throw new ReviewProtocolError('BAD_EVIDENCE', 'evaluateReview needs an Evidence object or receipt array');
  }

  const rankingsResult = evaluateAllRankings(request, evidence, scopeQueryIds);
  const scopedQueryIds = scopeQueryIds ?? request.queries.map((q) => q.id);

  const report = {
    requestId: request.requestId,
    scopeQueryIds,
    cutoff: request.cutoff,
    threshold: threshold ?? null,
    stage: rankingsResult.allDetermined ? 'rankings-determined' : 'features-pending',
    queryIds: scopedQueryIds,
    determinedQueryIds: rankingsResult.determinedQueryIds.filter((id) => scopedQueryIds.includes(id)),
    pendingQueryIds: rankingsResult.pendingQueryIds.filter((id) => scopedQueryIds.includes(id)),
    featureStatus: rankingsResult.statuses.map(publicFeatureStatus),
    rankings: Object.fromEntries(rankingsResult.statuses.map((r) => [r.queryId, publicRankings(r)])),
    labels: [...evidence.labels.entries()]
      .filter(([key]) => !scopeQueryIds || scopeQueryIds.includes(parseCandidateKey(key).queryId))
      .map(([key, l]) => {
        const { queryId, candidateId } = parseCandidateKey(key);
        return { queryId, candidateId, label: l.label, source: l.source, receiptId: l.receiptId, qualified: true };
      }),
    requestLabels: request.queries.flatMap((q) => q.items
      .filter((it) => it.label === 0 || it.label === 1)
      .filter((it) => !scopeQueryIds || scopeQueryIds.includes(q.id))
      .map((it) => ({ queryId: q.id, candidateId: it.id, label: it.label, source: 'request', receiptId: null, qualified: true }))),
    countReceipts: evidence.counts
      .filter((c) => !scopeQueryIds || c.coverageKeys.every((k) => scopeQueryIds.includes(parseKeyQuery(k))))
      .map((c) => ({ receiptId: c.receiptId, source: c.source, requestId: c.requestId ?? null, count: c.count, coverage: c.coverage })),
    analysis: null,
    decision: null,
    probes: { labelProbes: [], countProbes: [], decisive: [], noSingleItemProbe: true },
    advice: [],
    pendingFeatureRequests: [],
  };

  if (!rankingsResult.allDetermined) {
    const asks = new Map();
    for (const r of rankingsResult.statuses) {
      for (const u of r.unresolved) {
        const owner = request.stationOwners.get(u.feature) ?? null;
        const k = `${u.feature}|${u.queryId}|${u.candidateId}`;
        if (!asks.has(k)) {
          asks.set(k, { queryId: u.queryId, candidateId: u.candidateId, model: u.model, round: u.round, nodeKey: u.nodeKey, feature: u.feature, station: owner });
        }
      }
    }
    report.pendingFeatureRequests = [...asks.values()];
    report.decision = decideAnalysis({ ready: false }, threshold);
    report.advice = [
      `尚有 ${report.pendingQueryIds.length} 个查询的双榜未确定；请相关站方回传 ${report.pendingFeatureRequests.length} 项路由判定/缺失确认后再进入评审。`,
    ];
    return report;
  }

  const analysis = analyzeCompletions(request, evidence, rankingsResult.rankings, {
    scopeQueryIds,
    cutoff: request.cutoff,
    threshold,
    maxCompletions,
  });

  report.analysis = {
    ready: true,
    cutoff: analysis.cutoff,
    threshold: analysis.threshold,
    completionCount: analysis.completionCount,
    validCompletionCount: analysis.validCompletionCount,
    invalidCompletionCount: analysis.invalidCompletionCount,
    deltaMin: analysis.deltaMin,
    deltaMax: analysis.deltaMax,
    perQueryRange: analysis.perQueryRange,
    classCounts: analysis.classCounts,
    witnesses: {
      min: serializeWitness(analysis.witnesses.min),
      max: serializeWitness(analysis.witnesses.max),
      pass: serializeWitness(analysis.witnesses.pass),
      fail: serializeWitness(analysis.witnesses.fail),
      invalid: serializeWitness(analysis.witnesses.invalid),
    },
  };
  report.decision = decideAnalysis(analysis, threshold);
  if (includeProbes && report.decision.verdict === 'undecided') {
    report.probes = findDecisiveProbes({
      request,
      evidence,
      rankings: rankingsResult.rankings,
      scopeQueryIds,
      threshold,
    });
  }
  report.advice = buildAdvice(report.decision, report.probes);
  return report;
}

function serializeWitness(w) {
  if (!w) return null;
  return { labels: w.labels, delta: w.evaluation.delta, evaluation: w.evaluation };
}

// ---------------------------------------------------------------------------
// 会话
// ---------------------------------------------------------------------------

function diffTransition(before, after, hadConflict) {
  const b = before.decision;
  const a = after.decision;
  if (before.stage === 'features-pending' || after.stage === 'features-pending') {
    return { transition: 'still-undecided', detail: 'features-pending', hadConflict };
  }
  if (!b.finalized && a.finalized) {
    return { transition: 'newly-finalized', from: b.verdict, to: a.verdict, finalClass: a.finalClass, hadConflict };
  }
  if (b.finalized && a.finalized && b.verdict === a.verdict) {
    return { transition: 'maintained', conclusion: a.verdict, hadConflict };
  }
  if (b.finalized && a.finalized && b.verdict !== a.verdict) {
    return { transition: 'conclusion-changed', from: b.verdict, to: a.verdict, hadConflict };
  }
  return { transition: 'still-undecided', from: b.verdict, to: a.verdict, hadConflict };
}

export class ReviewSession {
  constructor(input) {
    this.request = validateReviewRequest(input);
    this.evidence = createEmptyEvidence();
    this.accepted = [];
    this.byId = new Map();
    this.conflicts = [];
    this.rejected = [];
    this.history = [];
    this.version = 0;
    if (this.request.receipts.length) {
      this.ingestBatch(this.request.receipts);
    }
  }

  /** 入库一张原子回单。 */
  ingest(receipt) {
    return this._ingestOne(receipt);
  }

  /** 批量入库（支持 feature-batch），并给出相对批前的结论迁移。 */
  ingestBatch(receipts) {
    const safeEvaluate = () => {
      try {
        return { report: this.evaluate({ includeProbes: false }), error: null };
      } catch (err) {
        if (err instanceof ReviewEnumerationLimit) {
          return {
            report: { stage: 'analysis-limit', decision: { verdict: 'enumeration-limit', finalized: false } },
            error: err,
          };
        }
        throw err;
      }
    };
    const before = safeEvaluate().report;
    const outcomes = [];
    for (const raw of expandReceipts(receipts)) {
      outcomes.push(this._ingestOne(raw));
    }
    const after = safeEvaluate().report;
    const hadConflict = outcomes.some((o) => o.status === 'conflict');
    const transition = diffTransition(before, after, hadConflict);
    this.history.push({
      version: this.version,
      acceptedReceiptCount: this.accepted.length,
      conflictCount: this.conflicts.length,
      transition,
    });
    return { outcomes, transition };
  }

  _ingestOne(raw) {
    let norm;
    try {
      norm = normalizeReceipt(this.request, raw);
    } catch (err) {
      this.rejected.push({ receiptId: raw?.receiptId ?? null, source: raw?.source ?? null, error: { code: err.code ?? 'BAD_RECEIPT', message: err.message } });
      return { status: 'rejected', receiptId: raw?.receiptId ?? null, error: { code: err.code ?? 'BAD_RECEIPT', message: err.message } };
    }

    if (this.byId.has(norm.receiptId)) {
      const prior = this.byId.get(norm.receiptId);
      if (stableStringify(prior) === stableStringify(norm)) {
        return { status: 'duplicate', receiptId: norm.receiptId };
      }
      this.rejected.push({ receiptId: norm.receiptId, source: norm.source, error: { code: 'DUPLICATE_RECEIPT_ID', message: 'same receiptId with different payload' } });
      return { status: 'rejected', receiptId: norm.receiptId, error: { code: 'DUPLICATE_RECEIPT_ID', message: 'same receiptId with different payload' } };
    }

    let removedIds = [];
    let baseAccepted = this.accepted;
    if (norm.supersedes) {
      if (!this.byId.has(norm.supersedes)) {
        this.rejected.push({ receiptId: norm.receiptId, source: norm.source, error: { code: 'UNKNOWN_SUPERSEDE', message: `supersedes ${norm.supersedes} not found` } });
        return { status: 'rejected', receiptId: norm.receiptId, error: { code: 'UNKNOWN_SUPERSEDE', message: 'superseded receipt not found' } };
      }
      removedIds = [norm.supersedes];
      baseAccepted = this.accepted.filter((r) => r.receiptId !== norm.supersedes);
    }

    const candidateReceipts = [...baseAccepted, norm];
    let tentativeEvidence;
    try {
      tentativeEvidence = indexReceipts(this.request, candidateReceipts);
    } catch (err) {
      if (err instanceof FeatureEvidenceConflict) {
        const refs = err.detail?.existingReceiptId
          ? [{ receiptId: err.detail.existingReceiptId, source: err.detail.existingSource, type: 'feature' }]
          : [];
        return this._recordConflict(norm, err.detail, refs, err.message);
      }
      throw err;
    }

    if (!evidenceSatisfiable(this.request, tentativeEvidence)) {
      const { conflicting, fixedLabelConflict } = locateConstraintConflicts(this.request, candidateReceipts, norm);
      const detail = {
        kind: 'constraint-unsatisfiable',
        fixedLabelConflict,
        conflicting,
      };
      return this._recordConflict(norm, detail, conflicting, 'constraint set has no legal completion');
    }

    // 提交：有效证据推进到“最近的有效结果”。
    this.accepted = candidateReceipts;
    this.evidence = tentativeEvidence;
    this.byId.set(norm.receiptId, norm);
    for (const oldId of removedIds) this.byId.delete(oldId);
    this.version += 1;
    return { status: 'accepted', receiptId: norm.receiptId, superseded: removedIds };
  }

  _recordConflict(incoming, detail, conflicting, reason) {
    const queryIds = new Set(receiptQueryIds(incoming));
    for (const ref of conflicting ?? []) {
      const existing = this.accepted.find((r) => r.receiptId === ref.receiptId);
      if (existing) for (const qid of receiptQueryIds(existing)) queryIds.add(qid);
    }
    const conflict = {
      conflictId: `conflict-${this.conflicts.length + 1}`,
      retainedVersion: this.version,
      reason,
      queryIds: [...queryIds],
      incoming: { receiptId: incoming.receiptId, source: incoming.source, type: incoming.type },
      sources: [...new Set([
        incoming.source,
        ...(conflicting ?? []).map((c) => c.source),
        ...(detail?.existingSource ? [detail.existingSource] : []),
        ...(detail?.fixedLabelConflict ? ['request'] : []),
      ])],
      conflictingReceipts: conflicting ?? [],
      detail,
    };
    this.conflicts.push(conflict);
    return { status: 'conflict', receiptId: incoming.receiptId, conflict };
  }

  evaluate(options = {}) {
    return evaluateReview(this.request, this.evidence, options);
  }

  groups() {
    return deriveGroups(this.request, this.evidence);
  }

  publishGroup(groupId) {
    const group = this.groups().find((g) => g.id === groupId);
    if (!group) throw new ReviewProtocolError('UNKNOWN_GROUP', `Unknown group ${groupId}`);
    if (!group.publishable) throw new ReviewGroupBlocked(group);
    const report = this.evaluate({ scopeQueryIds: group.queryIds, includeProbes: true });
    const publication = {
      publicationId: `${this.request.requestId}/${group.id}@v${this.version}`,
      requestId: this.request.requestId,
      groupId: group.id,
      groupKind: group.kind,
      queryIds: group.queryIds,
      cutoff: this.request.cutoff,
      threshold: this.request.threshold ?? null,
      evidenceVersion: this.version,
      scores: Object.fromEntries(group.queryIds.map((qid) => [
        qid,
        {
          new: report.rankings[qid].ranking.new.map((r) => ({ candidateId: r.candidateId, score: r.score })),
          old: report.rankings[qid].ranking.old.map((r) => ({ candidateId: r.candidateId, score: r.score })),
        },
      ])),
      rankings: Object.fromEntries(group.queryIds.map((qid) => [qid, {
        full: report.rankings[qid].orderIds,
        topK: report.rankings[qid].topK,
      }])),
      labels: report.labels,
      requestLabels: report.requestLabels,
      countConstraints: report.countReceipts,
      conflicts: this.conflicts.filter((c) => touchesGroup(c, group.queryIds)),
      analysis: report.analysis,
      decision: report.decision,
      probes: report.probes,
      advice: report.advice,
    };
    publication.fingerprint = fingerprint({
      requestId: publication.requestId,
      groupId: publication.groupId,
      queryIds: publication.queryIds,
      cutoff: publication.cutoff,
      scores: publication.scores,
      rankings: publication.rankings,
      labels: [...publication.requestLabels, ...publication.labels].sort((a, b) =>
        `${a.queryId}/${a.candidateId}`.localeCompare(`${b.queryId}/${b.candidateId}`)),
      reviewStatus: {
        stage: report.stage,
        verdict: report.decision?.verdict ?? null,
        finalized: report.decision?.finalized ?? false,
        finalClass: report.decision?.finalClass ?? null,
        deltaRange: report.analysis ? { min: report.analysis.deltaMin, max: report.analysis.deltaMax } : null,
        classCounts: report.analysis?.classCounts ?? null,
      },
    });
    return Object.freeze(publication);
  }

  snapshot() {
    return {
      requestId: this.request.requestId,
      version: this.version,
      acceptedReceiptCount: this.accepted.length,
      receipts: this.accepted,
      conflicts: this.conflicts,
      rejected: this.rejected,
      history: this.history,
    };
  }
}

function receiptQueryIds(receipt) {
  if (!receipt) return [];
  if (receipt.type === 'count') {
    return [...new Set((receipt.coverageKeys ?? receipt.coverage?.map(candidateKey) ?? [])
      .map((k) => JSON.parse(k)[0]))];
  }
  if (receipt.queryId) return [receipt.queryId];
  return [];
}

function touchesGroup(conflict, queryIds) {
  const set = new Set(queryIds);
  return (conflict.queryIds ?? []).some((qid) => set.has(qid));
}

function createEmptyEvidence() {
  return { feature: new Map(), labels: new Map(), counts: [] };
}

/** 一站式入口：建会话、喂入初始回单、返回会话与总评估报告。 */
export function runReview(input) {
  const session = new ReviewSession(input);
  const report = session.evaluate();
  return { session, report };
}
