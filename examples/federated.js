import assert from 'node:assert/strict';

function close(value, expected, tolerance = 1e-9) {
  assert.ok(Math.abs(value - expected) <= tolerance, `Expected ${value} within ${tolerance} of ${expected}`);
}

import {
  trainRanking,
  rankQuery,
  evaluateRanking,
  summarizeFeatures,
  federatedDeployment,
  trainFederated,
  reviewFederated,
  verifyFederatedTraining,
  reissueRecord,
  digestTree,
} from '../src/index.js';

const schema = ['signal', 'flat'];
const groups = Array.from({ length: 5 }, (_, i) => ({ id: `q${i}`, items: [
  { id: 'irrelevant', features: [0.05 * i, 1], grade: 0 },
  { id: 'missing', features: [null, 1], grade: 0 },
  { id: 'partial', features: [1 + 0.05 * i, 1], grade: 1 },
  { id: 'best', features: [2 + 0.05 * i, 1], grade: 3 },
] }));
const options = { rounds: 9, depth: 3, minLeaf: 2, cutoff: 3 };
const allRounds = Array.from({ length: options.rounds }, (_, round) => round);

function assertStructureEqual(actual, expected, path = []) {
  const actualLeaf = Object.hasOwn(actual, 'value');
  assert.equal(actualLeaf, Object.hasOwn(expected, 'value'), `leaf shape at ${path.join('.')}`);
  if (actualLeaf) {
    assert.equal(actual.count, expected.count);
    close(actual.value, expected.value);
    return;
  }
  assert.equal(actual.feature, expected.feature);
  assert.equal(actual.threshold, expected.threshold);
  assert.equal(actual.missingLeft, expected.missingLeft);
  close(actual.gain, expected.gain);
  assertStructureEqual(actual.left, expected.left, [...path, 0]);
  assertStructureEqual(actual.right, expected.right, [...path, 1]);
}

const workflows = {
  // 分站协同训练与集中训练对照：结构、归属与名次一致，数值得分与指标按精度吻合。
  'federated-train'() {
    const deployment = federatedDeployment(groups, schema, 3);
    assert.ok(new Set(deployment.queries[0].holders.map((holder) => holder.station)).size > 1);
    const result = trainFederated(deployment, options);
    const reference = trainRanking(groups, schema, options);
    assert.equal(result.trees.length, reference.trees.length);
    result.trees.forEach((tree, round) => assertStructureEqual(tree, reference.trees[round], [round]));
    assert.equal(result.progress.length, reference.progress.length);
    result.progress.forEach((mean, index) => close(mean, reference.progress[index]));
    const order = rankQuery(result, { ...groups[0], id: 'held-out' });
    assert.equal(order[0].id, 'best');
    assert.equal(order[1].id, 'partial');
    close(evaluateRanking(result, groups).mean, evaluateRanking(reference, groups).mean);
    close(summarizeFeatures(result)[0].share, summarizeFeatures(reference)[0].share);
    // 协调端交接数据只含聚合矩与摘要，不含原始特征行。
    const handover = JSON.stringify(result.log);
    assert.ok(!handover.includes('"features"'));
    return { rounds: result.trees.length, stations: deployment.manifest.stations, progress: result.progress };
  },
  // 诚实日志：记录层复核与数据层核对都通过。
  'federated-review'() {
    const deployment = federatedDeployment(groups, schema, 3);
    const result = trainFederated(deployment, options);
    const review = reviewFederated(result, result.log, deployment.manifest, options);
    assert.equal(review.ok, true);
    assert.deepEqual(review.verified, allRounds);
    assert.deepEqual(review.recordProblems, []);
    assert.deepEqual(review.deviations, []);
    const audit = verifyFederatedTraining(result, deployment, options);
    assert.equal(audit.ok, true);
    return { verifiedRounds: review.verified, auditedRounds: audit.rounds };
  },
  // 记录缺项、报错、篡改都判为记录问题而非训练偏差；纠正后通过且已核实的树保留。
  'federated-record-repair'() {
    const deployment = federatedDeployment(groups, schema, 3);
    const result = trainFederated(deployment, options);
    const missing = structuredClone(result.log);
    missing.rounds[2].records = missing.rounds[2].records.filter((record) => record.station !== 'S1');
    let review = reviewFederated(result, missing, deployment.manifest, options);
    assert.equal(review.ok, false);
    assert.deepEqual(review.deviations, []);
    assert.equal(review.recordProblems.length, 1);
    assert.deepEqual(review.recordProblems[0], { round: 2, station: 'S1', reason: 'missing-record', detail: 'Station returned no record' });
    const errored = structuredClone(result.log);
    errored.rounds[3].records[0] = { station: errored.rounds[3].records[0].station, round: 3, error: 'station timeout' };
    review = reviewFederated(result, errored, deployment.manifest, options);
    assert.equal(review.recordProblems[0].reason, 'error-record');
    assert.deepEqual(review.deviations, []);
    const corrupted = structuredClone(result.log);
    corrupted.rounds[1].records[0].nodes[0].columns[0].missing[2] = 999;
    review = reviewFederated(result, corrupted, deployment.manifest, options);
    assert.equal(review.recordProblems[0].reason, 'digest-mismatch');
    assert.deepEqual(review.deviations, []);
    const repaired = structuredClone(missing);
    const reissued = reissueRecord(deployment, 'S1', 2, result.trees, options);
    assert.deepEqual(reissued, result.log.rounds[2].records.find((record) => record.station === 'S1'));
    repaired.rounds[2].records.push(reissued);
    review = reviewFederated(result, repaired, deployment.manifest, options);
    assert.equal(review.ok, true);
    assert.deepEqual(review.verified, allRounds);
    return { repaired: true, verifiedRounds: review.verified };
  },
  // 协调端训练决定有偏差：定位到首个偏差轮次，保留之前的正确轮次继续训练。
  'federated-deviation-resume'() {
    const deployment = federatedDeployment(groups, schema, 3);
    const result = trainFederated(deployment, options);
    assert.ok(!Object.hasOwn(result.trees[4], 'value'));
    const tamperedTrees = result.trees.map((tree, round) => (round === 4 ? { ...tree, threshold: tree.threshold + 0.5 } : tree));
    const tamperedLog = structuredClone(result.log);
    tamperedLog.rounds[4].treeDigest = digestTree(tamperedTrees[4]);
    const review = reviewFederated({ ...result, trees: tamperedTrees }, tamperedLog, deployment.manifest, options);
    assert.equal(review.ok, false);
    assert.equal(review.firstDeviation, 4);
    assert.deepEqual(review.recordProblems, []);
    assert.deepEqual(review.verified, [0, 1, 2, 3, 5, 6, 7, 8]);
    const resumed = trainFederated(deployment, options, { fromTrees: result.trees.slice(0, 4) });
    assert.equal(resumed.trees.length, options.rounds);
    resumed.trees.slice(0, 4).forEach((tree, round) => assert.equal(tree, result.trees[round]));
    assert.deepEqual(resumed.log.rounds.slice(0, 4).map((entry) => entry.carried), [true, true, true, true]);
    assert.equal(verifyFederatedTraining(resumed, deployment, options).ok, true);
    const combined = { ...resumed.log, rounds: [...result.log.rounds.slice(0, 4), ...resumed.log.rounds.slice(4)] };
    const reviewAfterResume = reviewFederated(resumed, combined, deployment.manifest, options);
    assert.equal(reviewAfterResume.ok, true);
    assert.deepEqual(reviewAfterResume.verified, allRounds);
    return { firstDeviation: review.firstDeviation, resumedRounds: resumed.trees.length, verifiedAfterResume: reviewAfterResume.verified };
  },
  // 相同数据换站或改变回传顺序：树、指标与复核结论完全相同。
  'federated-reassignment'() {
    const placements = [2, 3, 5, (queryId, candidateId) => `station-${(queryId.length + candidateId.length) % 4}`];
    const results = placements.map((placement) => trainFederated(federatedDeployment(groups, schema, placement), options));
    for (const result of results.slice(1)) {
      assert.deepEqual(result.trees, results[0].trees);
      assert.deepEqual(result.progress, results[0].progress);
    }
    const deployment = federatedDeployment(groups, schema, 3);
    const result = trainFederated(deployment, options);
    const shuffled = structuredClone(result.log);
    for (const round of shuffled.rounds) if (round.records) round.records.reverse();
    const review = reviewFederated(result, shuffled, deployment.manifest, options);
    assert.equal(review.ok, true);
    assert.deepEqual(review.verified, allRounds);
    return { placements: placements.length, identical: true, shuffledOrderVerified: review.verified.length };
  },
  // 无有效相关性标注：并列顺序稳定，NDCG 为空且不计入均值，复核语义不变。
  'federated-ties'() {
    const inputs = groups.map((query) => ({ ...query, items: query.items.map((item) => ({ ...item, grade: 0 })) }));
    const deployment = federatedDeployment(inputs, schema, 3);
    const result = trainFederated(deployment, options);
    assert.ok(result.progress.every((mean) => mean === null));
    assert.ok(result.log.rounds.every((entry) => entry.metrics.included === 0 && entry.metrics.mean === null));
    const order = rankQuery(result, { ...inputs[0], id: 'held-out' });
    assert.deepEqual(order.map(({ id }) => id), inputs[0].items.map(({ id }) => id));
    assert.equal(reviewFederated(result, result.log, deployment.manifest, options).ok, true);
    assert.equal(verifyFederatedTraining(result, deployment, options).ok, true);
    assert.throws(() => federatedDeployment([inputs[0], inputs[0]], schema, 2), RangeError);
    return { mean: result.progress.at(-1), included: result.log.rounds.at(-1).metrics.included };
  },
};

const selected = process.argv[2] ?? 'all';
const names = selected === 'all' ? Object.keys(workflows) : [selected];
for (const name of names) {
  if (!Object.hasOwn(workflows, name)) throw new Error(`Unknown workflow: ${name}`);
  console.log(JSON.stringify({ workflow: name, result: workflows[name]() }));
}
