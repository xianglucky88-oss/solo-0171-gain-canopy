import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runReviewScenario } from '../examples/review-scenario.js';

function phase(trace, name) {
  return trace.phases.find((p) => p.phase === name);
}

test('端到端分布式评审场景：待定->确定->范围/见证->新定案->冲突维持->分组发布->集中对账', () => {
  const trace = runReviewScenario();

  assert.equal(trace.final.verdict, 'pass');
  assert.equal(trace.final.finalized, true);
  assert.equal(trace.final.finalClass, 'pass');
  assert.equal(trace.final.conflicts, 1);
  assert.equal(trace.final.versions, 78);

  const p1 = phase(trace, 'feature-station-A-only');
  assert.equal(p1.stage, 'features-pending');
  assert.equal(p1.pendingQueryIds.length, 6);
  assert.ok(p1.pendingFeatureRequestCount > 0);
  assert.equal(p1.transition, 'still-undecided');

  const p2 = phase(trace, 'feature-all-stations');
  assert.equal(p2.stage, 'rankings-determined');
  assert.equal(p2.routingConsistency.allMatch, true);
  assert.equal(p2.routingConsistency.maxAbsScoreDiffNew, 0);
  assert.equal(p2.routingConsistency.maxAbsScoreDiffOld, 0);
  assert.equal(p2.privacyAudit.rawValueFieldPresent, false);
  assert.equal(p2.privacyAudit.featureRowsReconstructible, false);
  assert.deepEqual(p2.sampleRankings.rq0.new, ['c3', 'c2', 'c0', 'c1']);
  assert.deepEqual(p2.sampleRankings.rq0.old, ['c0', 'c1', 'c2', 'c3']);

  const p3 = phase(trace, 'count-receipts-range-and-witness');
  assert.equal(p3.completionCount, 32);
  assert.ok(p3.deltaRange.min < trace.threshold && p3.deltaRange.max >= trace.threshold);
  assert.deepEqual(p3.classCounts, { pass: 28, fail: 4, invalid: 0 });
  assert.equal(p3.decision.verdict, 'undecided');
  assert.ok(p3.oppositeDecisionWitness);
  assert.ok(p3.oppositeDecisionWitness.delta < trace.threshold);
  assert.equal(p3.decisiveLabelProbe.queryId, 'rq0');
  assert.equal(p3.decisiveLabelProbe.candidateId, 'c1');
  assert.equal(p3.decisiveLabelProbe.returnValue, 0);
  assert.equal(p3.decisiveLabelProbe.wouldFinalize, 'pass');
  assert.equal(p3.islandIndependentPublication.groupId, 'group-2');
  assert.match(p3.islandIndependentPublication.fingerprint, /^[0-9a-f]{64}$/);
  assert.deepEqual(p3.mainGroupBlockedBy, ['COUNT_RECEIPTS_PENDING']);

  const p4 = phase(trace, 'legal-label-evidence-newly-finalized');
  assert.equal(p4.transition.transition, 'newly-finalized');
  assert.equal(p4.transition.finalClass, 'pass');
  assert.equal(p4.decision.verdict, 'pass');
  assert.equal(p4.decision.finalized, true);

  const p5 = phase(trace, 'conflict-receipt-retained-last-valid');
  assert.equal(p5.outcome, 'conflict');
  assert.deepEqual(p5.sources.sort(), ['count-station-alpha', 'count-station-gamma']);
  assert.equal(p5.conflictingReceipts[0].receiptId, 'K3');
  assert.equal(p5.retainedVersion, 77);
  assert.equal(p5.transition, 'maintained');
  assert.equal(p5.decisionAfter, 'pass');

  const p6 = phase(trace, 'group-publications-and-reconciliation');
  assert.equal(p6.phase6Transition, 'maintained');
  assert.deepEqual(p6.groups.map((g) => g.id), ['group-1', 'group-2']);
  assert.ok(p6.groups.every((g) => g.publishable));
  assert.equal(p6.replayFingerprintMatch, true);
  assert.ok(p6.centralReconciliation.maxAbsDiff < 1e-9);
  assert.equal(p6.centralReconciliation.includedQueries, 5); // rq0 补全后全零，按跳过语义排除
});

test('场景重复运行结果（含分组指纹）确定一致', () => {
  const a = runReviewScenario();
  const b = runReviewScenario();
  const pubsA = phase(a, 'group-publications-and-reconciliation').publications.map((p) => [p.groupId, p.fingerprint]);
  const pubsB = phase(b, 'group-publications-and-reconciliation').publications.map((p) => [p.groupId, p.fingerprint]);
  assert.deepEqual(pubsB, pubsA);
  assert.deepEqual(b.final, a.final);
});
