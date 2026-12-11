// 上线评审端到端演示场景（被 examples/workflows.js 的 review 工作流调用）。
//
// 脚本以“站方模拟环境”持有完整原始特征表来签发回单；汇总端会话只收到
// 路由判定/缺失确认与标签、计数回单。场景按时间顺序演示：
//   1) 单站特征回单 -> 双榜待定；
//   2) 全部特征回单 -> 双榜确定，且与集中求分逐项一致、回单不含原始值；
//   3) 重叠覆盖计数回单 -> 整批新旧差可达范围 + 门槛未决 + 相反见证 + 单项探针；
//   4) 按探针补一张标签回单 -> 新定案达标；
//   5) 冲突计数回单 -> 给出冲突来源并保留最近有效结果，结论维持；
//   6) 应答声明的计数项 -> 主组与岛组分别独立发布，指纹可复算；
//   7) 用同一补全与既有 NDCG 集中口径对账。
import assert from 'node:assert/strict';
import { trainRanking } from '../src/index.js';
import {
  ReviewSession,
  ReviewGroupBlocked,
  issueStationReceipts,
  auditFeaturePrivacy,
  verifyRoutingConsistency,
  centralCompletionComparison,
  candidateKey,
} from '../src/review/index.js';

const SCHEMA = ['sigA', 'sigB', 'flat'];
const CUTOFF = 3;
const THRESHOLD = 0.1; // 调用方门槛：整批 Δ(新-旧) >= 0.1 等同达标

function trainingGroups(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: `train-${i}`,
    items: [
      { id: 'a0', features: [0.1 * i, 0.0, 1], grade: 0 },
      { id: 'a1', features: [null, 0.05 + 0.01 * i, 1], grade: 0 },
      { id: 'a2', features: [1 + 0.05 * i, 0.5 + 0.02 * i, 1], grade: 1 },
      { id: 'a3', features: [2 + 0.05 * i, 1 + 0.02 * i, 1], grade: 3 },
    ],
  }));
}

function reviewQueries() {
  return [0, 1, 2, 3, 4, 5].map((i) => ({
    id: `rq${i}`,
    items: [
      { id: 'c0', features: [0.1 * i, 0.0, 1] },
      { id: 'c1', features: [null, 0.05 + 0.01 * i, 1] },
      { id: 'c2', features: [1 + 0.05 * i, 0.5 + 0.02 * i, 1] },
      { id: 'c3', features: [2 + 0.05 * i, 1 + 0.02 * i, 1] },
    ],
  }));
}

const KNOWN_LABELS = {
  rq0: { c0: 0 },
  rq1: { c0: 0, c3: 1 },
  rq2: { c1: 0, c2: 1 },
  rq3: { c0: 0, c3: 1 },
  rq4: { c0: 0, c1: 0, c2: 1 },
  rq5: { c0: 0, c1: 1, c3: 1 },
};

const STATIONS = [
  { id: 'station-A', features: ['sigA'] },
  { id: 'station-B', features: ['sigB'] },
  { id: 'station-C', features: ['flat'] },
];

// 覆盖范围可重叠的计数回单：K1/K2/K3 共同约束 rq0..rq3 的同一份补标；
// K5 只约束岛组 rq4/rq5，与主组没有共用计数约束。
const COUNT_RECEIPTS = [
  {
    type: 'count', receiptId: 'K1', source: 'count-station-alpha', count: 1,
    coverage: [
      { queryId: 'rq0', candidateId: 'c2' },
      { queryId: 'rq0', candidateId: 'c3' },
      { queryId: 'rq1', candidateId: 'c3' },
    ],
  },
  {
    type: 'count', receiptId: 'K2', source: 'count-station-beta', count: 1,
    coverage: [
      { queryId: 'rq1', candidateId: 'c2' },
      { queryId: 'rq2', candidateId: 'c2' },
      { queryId: 'rq2', candidateId: 'c3' },
    ],
  },
  {
    type: 'count', receiptId: 'K3', source: 'count-station-alpha', count: 1,
    coverage: [
      { queryId: 'rq2', candidateId: 'c3' },
      { queryId: 'rq3', candidateId: 'c2' },
    ],
  },
  {
    type: 'count', receiptId: 'K5', source: 'count-station-island', count: 1,
    coverage: [
      { queryId: 'rq4', candidateId: 'c3' },
      { queryId: 'rq5', candidateId: 'c2' },
    ],
  },
];

const COUNT_PLAN = [
  {
    id: 'K4', source: 'count-station-beta',
    coverage: [
      { queryId: 'rq3', candidateId: 'c1' },
      { queryId: 'rq3', candidateId: 'c2' },
      { queryId: 'rq3', candidateId: 'c3' },
    ],
  },
];

function labelsToCompletion(labelsByQuery) {
  const completion = {};
  for (const [queryId, byCandidate] of Object.entries(labelsByQuery)) {
    for (const [candidateId, label] of Object.entries(byCandidate)) {
      completion[candidateKey({ queryId, candidateId })] = label;
    }
  }
  return completion;
}

export function runReviewScenario() {
  const trace = { scenario: 'federated-dual-model-launch-review', schema: SCHEMA, cutoff: CUTOFF, threshold: THRESHOLD, phases: [] };
  const record = (phase, payload) => {
    trace.phases.push({ phase, ...payload });
  };

  // 两套已训练排序树：新模型 12 轮深树（两个信号列都进入分裂），
  // 旧模型为无有效分裂的基线（所有候选同分，按原查询次序稳定成榜）。
  const trained = trainingGroups(8);
  const modelNew = trainRanking(trained, SCHEMA, { rounds: 12, depth: 4, minLeaf: 2, cutoff: CUTOFF });
  const modelOld = trainRanking(trained, SCHEMA, { rounds: 12, depth: 4, minLeaf: 2, cutoff: CUTOFF, minGain: 1e9 });
  trace.models = {
    newTrees: modelNew.trees.length,
    oldTrees: modelOld.trees.length,
    newSplitFeatures: countSplitFeatures(modelNew, SCHEMA),
    oldSplitFeatures: countSplitFeatures(modelOld, SCHEMA),
  };
  assert.ok(trace.models.newSplitFeatures.sigA > 0 && trace.models.newSplitFeatures.sigB > 0, '新模型必须同时使用两个站的特征');
  assert.deepEqual(trace.models.oldSplitFeatures, {}, '旧基线无分裂，同分走原次序');

  const queries = reviewQueries();
  for (const q of queries) {
    for (const item of q.items) {
      const label = KNOWN_LABELS[q.id]?.[item.id];
      if (label !== undefined) item.label = label;
    }
  }

  // 站方模拟环境中的完整原始特征行（汇总端永远拿不到这张表）。
  const rawTable = new Map();
  for (const q of queries) {
    for (const item of q.items) {
      rawTable.set(candidateKey({ queryId: q.id, candidateId: item.id }), {
        sigA: item.features[0], sigB: item.features[1], flat: item.features[2],
      });
    }
  }

  const requestBase = {
    requestId: 'launch-review-2026-12',
    models: { new: modelNew, old: modelOld },
    cutoff: CUTOFF,
    queries,
    stations: STATIONS,
    countRequests: COUNT_PLAN,
    threshold: THRESHOLD,
  };

  const receiptsA = issueStationReceipts(STATIONS[0], requestBase, rawTable);
  const receiptsBC = [
    ...issueStationReceipts(STATIONS[1], requestBase, rawTable),
    ...issueStationReceipts(STATIONS[2], requestBase, rawTable),
  ];
  const allFeatureReceipts = [...receiptsA, ...receiptsBC];
  // 每查询 4 候选 × 每候选每站一张回单：6×4×3 = 72。
  assert.equal(receiptsA.length, 24); // station-A：6 查询 × 4 候选
  assert.equal(receiptsBC.length, 48); // station-B/C：2 站 × 24
  assert.equal(allFeatureReceipts.length, queries.length * queries[0].items.length * STATIONS.length);

  const session = new ReviewSession(requestBase);

  // 阶段 1：只有 station-A（sigA）回单，sigB 分裂节点尚未回传 -> 双榜待定。
  const phase1 = session.ingestBatch(receiptsA);
  const rep1 = session.evaluate({ includeProbes: false });
  assert.equal(rep1.stage, 'features-pending');
  assert.equal(rep1.pendingQueryIds.length, 6);
  assert.ok(rep1.pendingFeatureRequests.some((r) => r.feature === 'sigB' && r.station === 'station-B'));
  record('feature-station-A-only', {
    stage: rep1.stage,
    pendingQueryIds: rep1.pendingQueryIds,
    pendingFeatureRequestCount: rep1.pendingFeatureRequests.length,
    transition: phase1.transition.transition,
    samplePending: rep1.pendingFeatureRequests.slice(0, 2),
  });

  // 阶段 2：station-B/C 回单齐备 -> 双榜确定；与集中完整特征行求分逐值一致。
  const phase2 = session.ingestBatch(receiptsBC);
  const rep2 = session.evaluate({ includeProbes: false });
  assert.equal(rep2.stage, 'rankings-determined');
  const consistency = verifyRoutingConsistency(requestBase, session.evidence, rawTable);
  assert.ok(consistency.allMatch, '回单路由分数/榜单必须与集中处理一致');
  const privacy = auditFeaturePrivacy(allFeatureReceipts, requestBase);
  assert.equal(privacy.rawValueFieldPresent, false);
  assert.equal(privacy.featureRowsReconstructible, false);
  record('feature-all-stations', {
    stage: rep2.stage,
    transition: phase2.transition.transition,
    routingConsistency: {
      allMatch: consistency.allMatch,
      maxAbsScoreDiffNew: Math.max(...consistency.checks.map((c) => c.maxAbsScoreDiffNew ?? 0)),
      maxAbsScoreDiffOld: Math.max(...consistency.checks.map((c) => c.maxAbsScoreDiffOld ?? 0)),
      rankingsMatch: consistency.checks.every((c) => c.rankingNewMatch && c.rankingOldMatch),
    },
    privacyAudit: {
      rawValueFieldPresent: privacy.rawValueFieldPresent,
      featureRowsReconstructible: privacy.featureRowsReconstructible,
      receiptFindings: privacy.findings.length,
    },
    sampleRankings: {
      rq0: { new: rep2.rankings.rq0.orderIds.new, old: rep2.rankings.rq0.orderIds.old },
    },
  });

  // 阶段 3：重叠计数回单入库 -> 可达范围、门槛未决、见证与探针。
  const phase3 = session.ingestBatch(COUNT_RECEIPTS);
  const rep3 = session.evaluate();
  const a3 = rep3.analysis;
  assert.equal(a3.ready, true);
  assert.ok(a3.completionCount > 1);
  assert.ok(a3.deltaMin < THRESHOLD && a3.deltaMax >= THRESHOLD, '门槛应横跨可达范围');
  assert.equal(rep3.decision.verdict, 'undecided');
  assert.ok(rep3.decision.classCounts.pass > 0 && rep3.decision.classCounts.fail > 0);
  const probe = rep3.probes.labelProbes.find((p) => p.queryId === 'rq0' && p.candidateId === 'c1' && p.returnValue === 0);
  assert.ok(probe, '应存在 rq0/c1=0 的单项标签定案探针');
  assert.equal(probe.wouldFinalize, 'pass');

  // 岛组在主组计数项 K4 未应答时即可独立发布。
  const groups = session.groups();
  const island = groups.find((g) => g.queryIds.includes('rq4') && g.queryIds.includes('rq5'));
  const mainGroup = groups.find((g) => g.queryIds.includes('rq0'));
  assert.equal(island.publishable, true);
  assert.equal(mainGroup.publishable, false);
  assert.ok(mainGroup.blockers.some((b) => b.code === 'COUNT_RECEIPTS_PENDING'));
  const islandPublication = session.publishGroup(island.id);
  assert.deepEqual(islandPublication.queryIds, ['rq4', 'rq5']);
  assert.throws(() => session.publishGroup(mainGroup.id), ReviewGroupBlocked);

  record('count-receipts-range-and-witness', {
    transition: phase3.transition.transition,
    completionCount: a3.completionCount,
    validCompletionCount: a3.validCompletionCount,
    invalidCompletionCount: a3.invalidCompletionCount,
    deltaRange: { min: a3.deltaMin, max: a3.deltaMax },
    perQueryRange: a3.perQueryRange,
    classCounts: rep3.decision.classCounts,
    decision: { verdict: rep3.decision.verdict, finalized: rep3.decision.finalized, reasons: rep3.decision.reasons },
    oppositeDecisionWitness: rep3.decision.witnesses?.oppositeDecision
      ? { demonstrates: rep3.decision.witnesses.oppositeDecision.demonstrates, delta: rep3.decision.witnesses.oppositeDecision.witness.delta, labels: rep3.decision.witnesses.oppositeDecision.witness.labels }
      : null,
    noValidMetricWitness: rep3.decision.witnesses?.noValidMetric ? 'present' : null,
    decisiveLabelProbe: {
      kind: probe.kind, queryId: probe.queryId, candidateId: probe.candidateId, returnValue: probe.returnValue,
      wouldFinalize: probe.wouldFinalize, deltaRange: probe.deltaRange,
    },
    islandIndependentPublication: { groupId: islandPublication.groupId, fingerprint: islandPublication.fingerprint, decision: islandPublication.decision.verdict },
    mainGroupBlockedBy: mainGroup.blockers.map((b) => b.code),
    advice: rep3.advice,
  });

  // 阶段 4：按探针单独补 rq0/c1=0 的合格标签回单 -> 新定案达标。
  const labelReceipt = {
    type: 'label', receiptId: 'L-rq0-c1-0', source: 'label-station-review',
    queryId: 'rq0', candidateId: 'c1', label: 0,
  };
  const phase4 = session.ingestBatch([labelReceipt]);
  const rep4 = session.evaluate({ includeProbes: false });
  assert.equal(phase4.transition.transition, 'newly-finalized');
  assert.equal(phase4.transition.finalClass, 'pass');
  assert.equal(rep4.decision.finalized, true);
  assert.equal(rep4.decision.verdict, 'pass');
  record('legal-label-evidence-newly-finalized', {
    receipt: { receiptId: labelReceipt.receiptId, source: labelReceipt.source, value: 0 },
    transition: phase4.transition,
    decision: { verdict: rep4.decision.verdict, finalized: rep4.decision.finalized, finalClass: rep4.decision.finalClass, deltaRange: rep4.decision.deltaRange, classCounts: rep4.decision.classCounts },
  });

  // 阶段 5：冲突计数回单（与 K3 对同一覆盖 {rq2/c3,rq3/c2} 要求不同计数）。
  const conflictReceipt = {
    type: 'count', receiptId: 'C6-conflict', source: 'count-station-gamma', count: 2,
    coverage: [
      { queryId: 'rq2', candidateId: 'c3' },
      { queryId: 'rq3', candidateId: 'c2' },
    ],
  };
  const phase5 = session.ingestBatch([conflictReceipt]);
  const conflictOutcome = phase5.outcomes[0];
  assert.equal(conflictOutcome.status, 'conflict');
  assert.ok(conflictOutcome.conflict.sources.includes('count-station-gamma'));
  assert.ok(conflictOutcome.conflict.sources.includes('count-station-alpha'));
  assert.equal(session.conflicts.length, 1);
  // 冲突回单被隔离，不推进有效证据版本：此时有效回单为 72 张特征 + K1/K2/K3/K5
  // 四张计数 + 1 张探针标签 = 77；“保留最近的有效结果”即保留该版本。
  assert.equal(session.version, 77);
  assert.equal(session.accepted.length, 77);
  const rep5 = session.evaluate({ includeProbes: false });
  assert.equal(rep5.decision.verdict, 'pass'); // 最近有效结果保留，原结论维持
  assert.equal(phase5.transition.transition, 'maintained');
  record('conflict-receipt-retained-last-valid', {
    outcome: conflictOutcome.status,
    conflictId: conflictOutcome.conflict.conflictId,
    sources: conflictOutcome.conflict.sources,
    conflictingReceipts: conflictOutcome.conflict.conflictingReceipts,
    retainedVersion: conflictOutcome.conflict.retainedVersion,
    transition: phase5.transition.transition,
    decisionAfter: rep5.decision.verdict,
  });

  // 阶段 6：应答 K4 计数项，回报 k=2（在当前证据下可行且收窄补全）。
  const k4Receipt = {
    type: 'count', receiptId: 'K4-answer', source: 'count-station-beta', requestId: 'K4', count: 2,
    coverage: COUNT_PLAN[0].coverage,
  };
  const phase6 = session.ingestBatch([k4Receipt]);
  assert.equal(phase6.outcomes[0].status, 'accepted');
  assert.equal(session.version, 78);
  assert.equal(session.accepted.length, 78);
  const rep6 = session.evaluate({ includeProbes: false });
  assert.equal(rep6.decision.verdict, 'pass');
  assert.equal(phase6.transition.transition, 'maintained');

  // 主组现在可独立发布；两组产物与全局报告切片一致，且重放同证据指纹一致。
  const groupsAfter = session.groups();
  const mainNow = groupsAfter.find((g) => g.queryIds.includes('rq0'));
  assert.equal(mainNow.publishable, true);
  const mainPublication = session.publishGroup(mainNow.id);
  const islandPublication2 = session.publishGroup(island.id);
  // 分组隔离：岛组发布物不得携带主组的探针标签。
  assert.ok(islandPublication2.labels.every((l) => l.queryId === 'rq4' || l.queryId === 'rq5'));
  assert.ok(!islandPublication2.labels.some((l) => l.queryId === 'rq0'));
  assert.ok(mainPublication.labels.some((l) => l.receiptId === 'L-rq0-c1-0'));
  for (const qid of mainNow.queryIds) {
    assert.deepEqual(
      mainPublication.scores[qid].new.map((x) => x.score),
      rep6.rankings[qid].ranking.new.map((x) => x.score),
    );
    assert.deepEqual(mainPublication.rankings[qid].full.new, rep6.rankings[qid].orderIds.new);
    assert.deepEqual(mainPublication.rankings[qid].topK.new.map((r) => r.candidateId),
      rep6.rankings[qid].orderIds.new.slice(0, CUTOFF));
  }
  const replaySession = new ReviewSession({
    ...requestBase,
    receipts: session.snapshot().receipts,
  });
  const replayMain = replaySession.publishGroup(mainNow.id);
  assert.equal(replayMain.fingerprint, mainPublication.fingerprint);
  assert.match(mainPublication.fingerprint, /^[0-9a-f]{64}$/);

  // 阶段 7：用最终最小 Δ 见证的完整补全，按既有 NDCG 集中口径对账。
  const finalReport = session.evaluate({ includeProbes: false });
  const minWitness = finalReport.analysis.witnesses.min;
  const completion = labelsToCompletion(minWitness.labels);
  const central = centralCompletionComparison(requestBase, completion, rawTable);
  assert.ok(Math.abs(central.meanChange - minWitness.delta) < 1e-9,
    `central ${central.meanChange} vs distributed ${minWitness.delta}`);

  record('group-publications-and-reconciliation', {
    phase6Transition: phase6.transition.transition,
    groups: groupsAfter.map((g) => ({ id: g.id, kind: g.kind, queryIds: g.queryIds, publishable: g.publishable })),
    publications: [
      { groupId: mainPublication.groupId, queryIds: mainPublication.queryIds, fingerprint: mainPublication.fingerprint, verdict: mainPublication.decision.verdict, deltaRange: mainPublication.decision.deltaRange },
      { groupId: islandPublication2.groupId, queryIds: islandPublication2.queryIds, fingerprint: islandPublication2.fingerprint, verdict: islandPublication2.decision.verdict, deltaRange: islandPublication2.decision.deltaRange },
    ],
    replayFingerprintMatch: replayMain.fingerprint === mainPublication.fingerprint,
    centralReconciliation: { distributedDelta: minWitness.delta, centralMeanChange: central.meanChange, includedQueries: central.included, maxAbsDiff: Math.abs(central.meanChange - minWitness.delta) },
  });

  trace.final = {
    verdict: rep6.decision.verdict,
    finalized: rep6.decision.finalized,
    finalClass: rep6.decision.finalClass,
    deltaRange: { min: finalReport.analysis.deltaMin, max: finalReport.analysis.deltaMax },
    completionCount: finalReport.analysis.completionCount,
    conflicts: session.conflicts.length,
    versions: session.version,
  };
  return trace;
}

function countSplitFeatures(model, schema) {
  const counts = {};
  for (const tree of model.trees) {
    (function walk(node) {
      if (Object.hasOwn(node, 'value')) return;
      const name = schema[node.feature];
      counts[name] = (counts[name] ?? 0) + 1;
      walk(node.left);
      walk(node.right);
    })(tree);
  }
  return counts;
}
