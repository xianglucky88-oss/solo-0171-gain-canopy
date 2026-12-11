import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensembleScore } from '../src/boost/score.js';
import { explainCandidate } from '../src/index.js';
import {
  ReviewSession,
  ReviewGroupBlocked,
  ReviewProtocolError,
  decideAnalysis,
  issueStationReceipts,
  auditFeaturePrivacy,
  verifyRoutingConsistency,
  centralCompletionComparison,
  candidateKey,
  evaluateAllRankings,
  createEvidence,
  indexReceipts,
  analyzeCompletions,
  evaluateCompletion,
} from '../src/review/index.js';

const D = 1 / Math.log2(3); // 榜深 2 时第 2 名折损
const EPS = 1e-9;
const discount = (rank) => 1 / Math.log2(rank + 2);
const gain = (grade) => 2 ** grade - 1;

// 手构双模型：新模型把候选排为 c > a > b（叶值 10/0/-10），
// 旧模型是单叶常量树 -> 所有同分，按原始次序 a,b,c 成榜。
function handModels() {
  const newTree = {
    feature: 0,
    threshold: 0.5,
    missingLeft: false,
    left: {
      feature: 0,
      threshold: 0.1,
      missingLeft: false,
      left: { value: 10 },
      right: { value: 0 },
    },
    right: { value: -10 },
  };
  return {
    new: { schema: ['x'], rate: 1, cutoff: 2, trees: [newTree] },
    old: { schema: ['x'], rate: 1, cutoff: 2, trees: [{ value: 0 }] },
  };
}

function handQuery() {
  return {
    id: 'q1',
    items: [
      { id: 'a', features: [0.2] },
      { id: 'b', features: [0.8] },
      { id: 'c', features: [0.0] },
    ],
  };
}

function handFixture(overrides = {}) {
  const query = overrides.query ?? handQuery();
  const rawTable = new Map();
  const queries = overrides.queries ?? [query];
  for (const q of queries) {
    for (const item of q.items) {
      rawTable.set(candidateKey({ queryId: q.id, candidateId: item.id }), { x: item.features?.[0] ?? null });
    }
  }
  const request = {
    requestId: 'hand-review',
    models: overrides.models ?? handModels(),
    cutoff: overrides.cutoff ?? 2,
    queries,
    stations: [{ id: 'st-x', features: ['x'] }],
  };
  if (overrides.threshold !== undefined) request.threshold = overrides.threshold;
  if (overrides.countRequests) request.countRequests = overrides.countRequests;
  if (overrides.groups) request.groups = overrides.groups;
  const station = { id: 'st-x', features: ['x'] };
  const receipts = issueStationReceipts(station, request, rawTable);
  return { request, rawTable, station, receipts };
}

function completionFromLabels(labelsByQuery) {
  const completion = {};
  for (const [queryId, byCandidate] of Object.entries(labelsByQuery)) {
    for (const [candidateId, label] of Object.entries(byCandidate)) {
      completion[candidateKey({ queryId, candidateId })] = label;
    }
  }
  return completion;
}

// 独立于实现的 NDCG 期望值（与 PROJECT_SPEC 同一公式，测试内显式重写）。
function expectedDelta(grades, orderNew, orderOld, cutoff = 2) {
  const dcg = (order, g) => order.slice(0, cutoff).reduce(
    (sum, id, rank) => sum + gain(g[id]) * discount(rank), 0,
  );
  const idealOrder = Object.keys(grades).sort((x, y) => grades[y] - grades[x]);
  const ideal = dcg(idealOrder, grades);
  return dcg(orderNew, grades) / ideal - dcg(orderOld, grades) / ideal;
}

const k1AllPositive = {
  type: 'count', receiptId: 'K1', source: 'cnt', count: 1, coverage: [
    { queryId: 'q1', candidateId: 'a' }, { queryId: 'q1', candidateId: 'b' }, { queryId: 'q1', candidateId: 'c' }],
};

test('回单路由的分数与榜单和集中完整特征行完全一致，同分走原次序', () => {
  const fx = handFixture();
  const evidence = indexReceipts(fx.request, fx.receipts);
  const ranked = evaluateAllRankings(fx.request, evidence);
  assert.equal(ranked.allDetermined, true);
  const r = ranked.rankings.get('q1');
  assert.deepEqual(r.scores.new, [0, -10, 10]); // 对齐原始候选 a,b,c
  assert.deepEqual(r.orderIds.new, ['c', 'a', 'b']);
  assert.deepEqual(r.scores.old, [0, 0, 0]);
  assert.deepEqual(r.orderIds.old, ['a', 'b', 'c']); // 旧基线全同分 -> 原始次序

  const centralNew = fx.request.queries[0].items.map((it) =>
    ensembleScore(fx.request.models.new.trees, 1, [it.features[0]]));
  assert.deepEqual(centralNew, r.scores.new);

  const verify = verifyRoutingConsistency(fx.request, evidence, fx.rawTable);
  assert.equal(verify.allMatch, true);
  assert.equal(verify.checks[0].maxAbsScoreDiffNew, 0);
  assert.equal(verify.checks[0].maxAbsScoreDiffOld, 0);
});

test('回单不含原始数值，且同一判定区间内的不同原始值产生完全相同回单', () => {
  const fx = handFixture();
  const audit = auditFeaturePrivacy(fx.receipts, fx.request);
  assert.equal(audit.rawValueFieldPresent, false);
  assert.equal(audit.featureRowsReconstructible, false);

  const cFinding = audit.findings.find((f) => f.queryId === 'q1' && f.candidateId === 'c' && f.feature === 'x');
  assert.deepEqual(cFinding.feasibleInterval, { lowerExclusive: -Infinity, upperInclusive: 0.1, feasible: true });
  const bFinding = audit.findings.find((f) => f.queryId === 'q1' && f.candidateId === 'b' && f.feature === 'x');
  assert.deepEqual(bFinding.feasibleInterval, { lowerExclusive: 0.5, upperInclusive: Infinity, feasible: true });
  assert.equal(cFinding.exactRecoveryPossible, false);

  const table2 = new Map(fx.rawTable);
  table2.set(candidateKey({ queryId: 'q1', candidateId: 'c' }), { x: -0.9 });
  const receipts2 = issueStationReceipts(fx.station, fx.request, table2);
  assert.equal(
    JSON.stringify(receipts2.find((r) => r.candidateId === 'c')),
    JSON.stringify(fx.receipts.find((r) => r.candidateId === 'c')),
  );

  const table3 = new Map(fx.rawTable);
  table3.set(candidateKey({ queryId: 'q1', candidateId: 'b' }), { x: 1.5 });
  const receipts3 = issueStationReceipts(fx.station, fx.request, table3);
  assert.equal(
    JSON.stringify(receipts3.find((r) => r.candidateId === 'b')),
    JSON.stringify(fx.receipts.find((r) => r.candidateId === 'b')),
  );
});

test('站方确认缺失后按模型保存的 missingLeft 路由，与 explainCandidate 一致', () => {
  const models = {
    new: { schema: ['x'], rate: 1, cutoff: 2, trees: [
      { feature: 0, threshold: 0.5, missingLeft: true, left: { value: 10 }, right: { value: -7 } }] },
    old: { schema: ['x'], rate: 1, cutoff: 2, trees: [{ value: 0 }] },
  };
  const request = {
    requestId: 'missing-hand', models, cutoff: 2,
    queries: [{ id: 'qm', items: [{ id: 'm', features: [null] }] }],
    stations: [{ id: 'st-x', features: ['x'] }],
  };
  const rawTable = new Map([[candidateKey({ queryId: 'qm', candidateId: 'm' }), { x: null }]]);
  const receipts = issueStationReceipts({ id: 'st-x', features: ['x'] }, request, rawTable);
  const ranked = evaluateAllRankings(request, indexReceipts(request, receipts));
  const r = ranked.rankings.get('qm');
  assert.equal(r.determined, true);
  assert.equal(r.scores.new[0], 10); // missingLeft=true -> 左叶
  const explained = explainCandidate(models.new, [null]);
  assert.ok(Math.abs(explained.score - r.scores.new[0]) < EPS);
});

test('特征未回传且会改变结果时保留待定；不影响结果的退化分裂可直接确定', () => {
  const fx = handFixture();
  const ranked = evaluateAllRankings(fx.request, createEvidence());
  assert.equal(ranked.allDetermined, false);
  const r = ranked.rankings.get('q1');
  assert.equal(r.determined, false);
  const candB = r.candidates.find((c) => c.candidateId === 'b');
  assert.equal(candB.new.status, 'pending');
  assert.deepEqual(candB.new.range, { min: -10, max: 10 });
  assert.ok(r.unresolved.some((u) => u.feature === 'x' && u.nodeKey === 'new:0:root'));

  const invariantModels = {
    new: { schema: ['x'], rate: 1, cutoff: 2, trees: [
      { feature: 0, threshold: 0.5, missingLeft: false, left: { value: 3 }, right: { value: 3 } }] },
    old: { schema: ['x'], rate: 1, cutoff: 2, trees: [{ value: 0 }] },
  };
  const inv = handFixture({ models: invariantModels });
  const invRanked = evaluateAllRankings(inv.request, createEvidence());
  assert.equal(invRanked.allDetermined, true);
  assert.equal(invRanked.rankings.get('q1').scores.new[0], 3);
});

test('重叠覆盖的计数回单约束同一份补标，可达范围与手算 NDCG 一致', () => {
  const fx = handFixture();
  const session = new ReviewSession(fx.request);
  session.ingestBatch(fx.receipts);
  session.ingestBatch([k1AllPositive]);
  const report = session.evaluate();
  assert.equal(report.analysis.completionCount, 3);

  const rankings = evaluateAllRankings(fx.request, session.evidence).rankings;
  const orderNew = ['c', 'a', 'b'];
  const orderOld = ['a', 'b', 'c'];
  const cases = {
    a: { a: 1, b: 0, c: 0, delta: D - 1 },
    b: { a: 0, b: 1, c: 0, delta: -D },
    c: { a: 0, b: 0, c: 1, delta: 1 },
  };
  for (const [name, spec] of Object.entries(cases)) {
    const completion = completionFromLabels({ q1: { a: spec.a, b: spec.b, c: spec.c } });
    const result = evaluateCompletion(completion, fx.request, rankings, 2);
    assert.ok(result.valid, `case ${name} should be valid`);
    assert.ok(Math.abs(result.delta - spec.delta) < EPS, `case ${name}: ${result.delta} vs ${spec.delta}`);
    const independent = expectedDelta({ a: spec.a, b: spec.b, c: spec.c }, orderNew, orderOld);
    assert.ok(Math.abs(result.delta - independent) < EPS);
  }
  assert.ok(Math.abs(report.analysis.deltaMin - (-D)) < EPS);
  assert.ok(Math.abs(report.analysis.deltaMax - 1) < EPS);
  assert.deepEqual(report.analysis.witnesses.min.labels.q1, { a: 0, b: 1, c: 0 });
  assert.deepEqual(report.analysis.witnesses.max.labels.q1, { a: 0, b: 0, c: 1 });

  // 两个重叠覆盖 {a,b}=1 与 {b,c}=1：联立后只有 2 个合法补全。
  const fx2 = handFixture();
  const s2 = new ReviewSession(fx2.request);
  s2.ingestBatch(fx2.receipts);
  s2.ingestBatch([
    { type: 'count', receiptId: 'Ca', source: 'cnt', count: 1, coverage: [
      { queryId: 'q1', candidateId: 'a' }, { queryId: 'q1', candidateId: 'b' }] },
    { type: 'count', receiptId: 'Cb', source: 'cnt', count: 1, coverage: [
      { queryId: 'q1', candidateId: 'b' }, { queryId: 'q1', candidateId: 'c' }] },
  ]);
  const r2 = s2.evaluate();
  assert.equal(r2.analysis.completionCount, 2);
  assert.ok(Math.abs(r2.analysis.deltaMin - (-D)) < EPS);
  assert.ok(Math.abs(r2.analysis.deltaMax - D / (1 + D)) < EPS);
});

test('零理想增益查询沿用跳过语义；整批无有效指标单列为 invalid 见证', () => {
  const synRequest = {
    requestId: 'syn', cutoff: 2, threshold: 0,
    queries: [
      { id: 'q-zero', items: [{ id: 'z0', label: 0 }, { id: 'z1', label: 0 }] },
      { id: 'q-puzzle', items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] },
    ],
  };
  const puzzleRanking = { determined: true, orderIds: { new: ['c', 'a', 'b'], old: ['a', 'b', 'c'] } };
  const rankings = new Map([
    ['q-zero', { determined: true, orderIds: { new: ['z0', 'z1'], old: ['z0', 'z1'] } }],
    ['q-puzzle', puzzleRanking],
  ]);
  const analysis = analyzeCompletions(synRequest, createEvidence(), rankings, { threshold: 0 });
  assert.equal(analysis.completionCount, 8);
  assert.equal(analysis.invalidCompletionCount, 1);
  assert.equal(analysis.classCounts.invalid, 1);
  assert.ok(analysis.witnesses.invalid);
  assert.deepEqual(analysis.witnesses.invalid.evaluation.skippedQueryIds.sort(), ['q-puzzle', 'q-zero']);

  const decision = decideAnalysis(analysis, 0);
  assert.equal(decision.verdict, 'undecided');
  assert.ok(decision.witnesses.noValidMetric);
  assert.match(decision.reasons.join(' '), /无有效指标/);

  const bOnly = completionFromLabels({ 'q-puzzle': { a: 0, b: 1, c: 0 } });
  const res = evaluateCompletion(bOnly, synRequest, rankings, 2);
  assert.equal(res.rows.length, 1);
  assert.deepEqual(res.skippedQueryIds, ['q-zero']);
  assert.ok(Math.abs(res.delta - (-D)) < EPS);

  const twoQueryRequest = {
    ...synRequest,
    queries: [...synRequest.queries, { id: 'q-puzzle2', items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }],
  };
  rankings.set('q-puzzle2', puzzleRanking);
  const cOnlyBoth = completionFromLabels({
    'q-puzzle': { a: 0, b: 0, c: 1 },
    'q-puzzle2': { a: 0, b: 0, c: 1 },
  });
  assert.ok(Math.abs(evaluateCompletion(cOnlyBoth, twoQueryRequest, rankings, 2).delta - 1) < EPS);
  const bOnlyBoth = completionFromLabels({
    'q-puzzle': { a: 0, b: 1, c: 0 },
    'q-puzzle2': { a: 0, b: 1, c: 0 },
  });
  assert.ok(Math.abs(evaluateCompletion(bOnlyBoth, twoQueryRequest, rankings, 2).delta - (-D)) < EPS);
});

test('门槛分类、>= 等值语义、相反见证与单项探针', () => {
  const fx = handFixture({ threshold: 0 });
  const session = new ReviewSession(fx.request);
  session.ingestBatch(fx.receipts);
  session.ingestBatch([k1AllPositive]);
  const report = session.evaluate();
  assert.equal(report.decision.verdict, 'undecided');
  assert.deepEqual(report.decision.classCounts, { pass: 1, fail: 2, invalid: 0 });
  assert.equal(report.decision.witnesses.oppositeDecision.demonstrates, 'fail');
  const labelProbes = report.probes.labelProbes.map((p) => `${p.queryId}/${p.candidateId}=${p.returnValue}->${p.wouldFinalize}`);
  assert.ok(labelProbes.includes('q1/c=1->pass'));
  assert.ok(labelProbes.includes('q1/b=1->fail'));
  assert.ok(labelProbes.includes('q1/a=1->fail'));

  const atMaxFx = handFixture({ threshold: 1 });
  const atMax = new ReviewSession(atMaxFx.request);
  atMax.ingestBatch(atMaxFx.receipts);
  atMax.ingestBatch([k1AllPositive]);
  assert.deepEqual(atMax.evaluate().decision.classCounts, { pass: 1, fail: 2, invalid: 0 }); // Δ=1 按 >= 达标

  const passFx = handFixture({ threshold: -0.7 });
  const allPass = new ReviewSession(passFx.request);
  allPass.ingestBatch(passFx.receipts);
  allPass.ingestBatch([k1AllPositive]);
  const dp = allPass.evaluate().decision;
  assert.equal(dp.finalized, true);
  assert.equal(dp.verdict, 'pass');

  const failFx = handFixture({ threshold: 1.01 });
  const allFail = new ReviewSession(failFx.request);
  allFail.ingestBatch(failFx.receipts);
  allFail.ingestBatch([k1AllPositive]);
  const df = allFail.evaluate().decision;
  assert.equal(df.finalized, true);
  assert.equal(df.verdict, 'fail');

  const rangeFx = handFixture();
  const noThreshold = new ReviewSession(rangeFx.request);
  noThreshold.ingestBatch(rangeFx.receipts);
  noThreshold.ingestBatch([k1AllPositive]);
  assert.equal(noThreshold.evaluate().decision.verdict, 'range');
});

test('按单项探针补证后新定案，分组发布指纹可重放复算', () => {
  const fx = handFixture({ threshold: 0 });
  const session = new ReviewSession(fx.request);
  session.ingestBatch(fx.receipts);
  session.ingestBatch([k1AllPositive]);
  const probe = session.evaluate().probes.labelProbes.find((p) => p.candidateId === 'c' && p.returnValue === 1);
  assert.ok(probe);
  const res = session.ingestBatch([probe.receipt]);
  assert.equal(res.transition.transition, 'newly-finalized');
  assert.equal(res.transition.finalClass, 'pass');
  const report = session.evaluate();
  assert.equal(report.decision.finalized, true);
  assert.equal(report.decision.verdict, 'pass');
  assert.equal(report.analysis.completionCount, 1);

  const group = session.groups()[0];
  const pub = session.publishGroup(group.id);
  assert.match(pub.fingerprint, /^[0-9a-f]{64}$/);

  const replay = new ReviewSession({ ...fx.request, threshold: 0, receipts: session.snapshot().receipts });
  assert.equal(replay.publishGroup(group.id).fingerprint, pub.fingerprint);
});

test('冲突回单给出冲突来源并隔离，最近有效结果与范围保持；重复/非法回单被拒', () => {
  const fx = handFixture();
  const session = new ReviewSession(fx.request);
  session.ingestBatch(fx.receipts);
  session.ingestBatch([k1AllPositive]);
  const before = session.evaluate();
  assert.equal(before.analysis.completionCount, 3);
  const versionBefore = session.version;

  const conflict = { type: 'count', receiptId: 'K2', source: 'bad-station', count: 2, coverage: k1AllPositive.coverage };
  const outcome = session.ingest(conflict);
  assert.equal(outcome.status, 'conflict');
  assert.deepEqual(outcome.conflict.sources.sort(), ['bad-station', 'cnt']);
  assert.equal(outcome.conflict.conflictingReceipts[0].receiptId, 'K1');
  assert.equal(session.conflicts.length, 1);
  assert.equal(session.version, versionBefore);
  const after = session.evaluate();
  assert.equal(after.analysis.completionCount, 3);
  assert.ok(Math.abs(after.analysis.deltaMin - before.analysis.deltaMin) < EPS);

  // 已接受的 K1 同内容重投为幂等重复；同 id 不同载荷拒绝。
  assert.equal(session.ingest(k1AllPositive).status, 'duplicate');
  assert.equal(session.ingest({ ...k1AllPositive, count: 2 }).status, 'rejected');
  const badCount = session.ingest({ type: 'count', receiptId: 'bad-count', source: 's', count: 9, coverage: conflict.coverage });
  assert.equal(badCount.status, 'rejected');
  assert.equal(badCount.error.code, 'BAD_RECEIPT');
  const badType = session.ingest({ type: 'bogus', receiptId: 'bt', source: 's' });
  assert.equal(badType.status, 'rejected');
});

test('显式 supersedes 用新计数回单替换旧约束', () => {
  const fx = handFixture();
  const session = new ReviewSession(fx.request);
  session.ingestBatch(fx.receipts);
  session.ingestBatch([k1AllPositive]);
  const fix = { type: 'count', receiptId: 'K1-fix', source: 'cnt', supersedes: 'K1', count: 2, coverage: k1AllPositive.coverage };
  const res = session.ingest(fix);
  assert.equal(res.status, 'accepted');
  assert.deepEqual(res.superseded, ['K1']);
  assert.equal(session.byId.has('K1'), false);
  const report = session.evaluate();
  assert.equal(report.analysis.completionCount, 3);
  assert.deepEqual(report.countReceipts.map((c) => c.receiptId), ['K1-fix']);
});

function multiHandFixture() {
  const queries = ['q1', 'q2', 'q3'].map((id) => ({
    id,
    items: [
      { id: 'a', features: [0.2] },
      { id: 'b', features: [0.8] },
      { id: 'c', features: [0.0] },
    ],
  }));
  return handFixture({ queries });
}

test('计数超图连通分量即独立发布组；组结果与全局切片一致；跨组约束拦截发布', () => {
  const fx = multiHandFixture();
  const session = new ReviewSession(fx.request);
  session.ingestBatch(fx.receipts);
  session.ingestBatch([
    { type: 'count', receiptId: 'Ccross', source: 'cnt', count: 1, coverage: [
      { queryId: 'q1', candidateId: 'a' }, { queryId: 'q2', candidateId: 'a' }] },
    { type: 'count', receiptId: 'Cq3', source: 'cnt', count: 1, coverage: [
      { queryId: 'q3', candidateId: 'a' }, { queryId: 'q3', candidateId: 'b' }] },
  ]);
  const groups = session.groups();
  assert.equal(groups.length, 2);
  const singleton = groups.find((g) => g.queryIds.length === 1);
  assert.deepEqual(singleton.queryIds, ['q3']);
  assert.equal(singleton.publishable, true);
  const pub = session.publishGroup(singleton.id);
  assert.deepEqual(pub.queryIds, ['q3']);
  const global = session.evaluate({ includeProbes: false });
  assert.deepEqual(
    pub.scores.q3.new.map((r) => r.score),
    global.rankings.q3.ranking.new.map((r) => r.score),
  );
  assert.deepEqual(pub.rankings.q3.full.new, global.rankings.q3.orderIds.new);
  assert.deepEqual(pub.rankings.q3.topK.new.map((r) => r.candidateId), global.rankings.q3.orderIds.new.slice(0, 2));
  assert.equal(pub.fingerprint, session.publishGroup(singleton.id).fingerprint);

  const fx2 = multiHandFixture();
  const crossRequest = {
    ...fx2.request,
    groups: [
      { id: 'g12', queryIds: ['q1', 'q2'] },
      { id: 'g3', queryIds: ['q3'] },
    ],
  };
  const s2 = new ReviewSession(crossRequest);
  s2.ingestBatch(fx2.receipts);
  s2.ingestBatch([
    { type: 'count', receiptId: 'Cx', source: 'cnt', count: 1, coverage: [
      { queryId: 'q2', candidateId: 'a' }, { queryId: 'q3', candidateId: 'a' }] },
  ]);
  const g = s2.groups();
  assert.equal(g.length, 2);
  assert.ok(g.every((x) => !x.publishable));
  assert.ok(g.find((x) => x.id === 'g12').blockers.some((b) => b.code === 'CROSS_GROUP_COUNT_CONSTRAINT'));
  assert.throws(() => s2.publishGroup('g12'), ReviewGroupBlocked);
});

test('组发布物只包含本组查询的合格补标，不泄漏其他组的标签回单', () => {
  const fx = multiHandFixture();
  const session = new ReviewSession(fx.request);
  session.ingestBatch(fx.receipts);
  session.ingestBatch([
    { type: 'count', receiptId: 'Ccross', source: 'cnt', count: 1, coverage: [
      { queryId: 'q1', candidateId: 'a' }, { queryId: 'q2', candidateId: 'a' }] },
    { type: 'count', receiptId: 'Cq3', source: 'cnt', count: 1, coverage: [
      { queryId: 'q3', candidateId: 'a' }, { queryId: 'q3', candidateId: 'b' }] },
    { type: 'label', receiptId: 'L-q1-a', source: 'label-station', queryId: 'q1', candidateId: 'a', label: 1 },
  ]);
  const groups = session.groups();
  const q3 = groups.find((g) => g.queryIds.length === 1);
  const q12 = groups.find((g) => g.queryIds.length === 2);
  const pubQ3 = session.publishGroup(q3.id);
  assert.deepEqual(pubQ3.labels, []); // q1 的标签不得进入 q3 发布物
  const pubQ12 = session.publishGroup(q12.id);
  assert.deepEqual(pubQ12.labels.map((l) => l.receiptId), ['L-q1-a']);
  assert.ok(pubQ12.labels.every((l) => l.queryId === 'q1' || l.queryId === 'q2'));
});

test('请求与回单校验：schema 不兼容、非法榜深、重复查询、非法二值标签均拒绝', () => {
  const fx = handFixture();
  assert.throws(() => new ReviewSession({ ...fx.request, cutoff: 0 }), /Invalid metric cutoff/);
  assert.throws(
    () => new ReviewSession({ ...fx.request, models: {
      new: fx.request.models.new,
      old: { schema: ['y'], rate: 1, trees: [{ value: 0 }] },
    } }),
    /Ranking schemas are incompatible/,
  );
  const dupRequest = {
    ...fx.request,
    queries: [fx.request.queries[0], { id: 'q1', items: [{ id: 'z' }] }],
  };
  assert.throws(() => new ReviewSession(dupRequest), /Duplicate query/);
  const badLabelRequest = handFixture().request;
  badLabelRequest.queries[0].items[0].label = 2;
  assert.throws(() => new ReviewSession(badLabelRequest), ReviewProtocolError);

  const session = new ReviewSession(handFixture().request);
  const rejected = session.ingest({ type: 'label', receiptId: 'l-bad', source: 's', queryId: 'q1', candidateId: 'nope', label: 1 });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.error.code, 'BAD_RECEIPT');
});

test('集中补全对账与见证 Δ 一致（既有 evaluateScores 口径）', () => {
  const fx = handFixture();
  const session = new ReviewSession(fx.request);
  session.ingestBatch(fx.receipts);
  session.ingestBatch([k1AllPositive]);
  const witness = session.evaluate().analysis.witnesses.min;
  const completion = completionFromLabels(witness.labels);
  const central = centralCompletionComparison(fx.request, completion, fx.rawTable);
  assert.equal(central.included, 1);
  assert.ok(Math.abs(central.meanChange - witness.delta) < EPS);
});
