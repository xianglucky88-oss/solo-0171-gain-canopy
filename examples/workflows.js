import assert from 'node:assert/strict';

function close(value, expected, tolerance = 1e-8) {
  assert.ok(Math.abs(value - expected) <= tolerance, `Expected ${value} within ${tolerance} of ${expected}`);
}

import { trainRanking, rankQuery, evaluateRanking, compareRankers, explainCandidate, summarizeFeatures, planRound, createRoundSession, runRoundBatches } from '../src/index.js';

const schema = ['signal', 'flat'];
const groups = Array.from({ length: 5 }, (_, i) => ({ id: `q${i}`, items: [
  { id: 'irrelevant', features: [0.05 * i, 1], grade: 0 },
  { id: 'missing', features: [null, 1], grade: 0 },
  { id: 'partial', features: [1 + 0.05 * i, 1], grade: 1 },
  { id: 'best', features: [2 + 0.05 * i, 1], grade: 3 },
] }));
const options = { rounds: 9, depth: 3, minLeaf: 2, cutoff: 3 };
const train = () => trainRanking(groups, schema, options);
const query = { ...groups[0], id: 'held-out' };
const workflows = {
  train() {
    const model = train();
    assert.equal(model.trees.length, 9);
    assert.ok(model.progress.at(-1) > model.progress[0]);
    return model.progress;
  },
  rank() {
    const order = rankQuery(train(), query);
    assert.equal(order[0].id, 'best');
    assert.equal(order[1].id, 'partial');
    return order;
  },
  missing() {
    const model = train();
    const missing = explainCandidate(model, [null, 1]);
    const present = explainCandidate(model, [2, 1]);
    assert.ok(present.score > missing.score);
    assert.ok(missing.contributions.some(({ path }) => path.length));
    assert.throws(() => explainCandidate(model, [NaN, 1]), RangeError);
    return missing;
  },
  cutoff() {
    const result = evaluateRanking(train(), [query], 2);
    close(result.mean, 1);
    close(result.groups[0].ideal, 7 + 1 / Math.log2(3));
    return result;
  },
  comparison() {
    const baseline = trainRanking(groups, schema, { ...options, minGain: 1e9 });
    const result = compareRankers(train(), baseline, [query], 3);
    assert.ok(result.meanChange > 0);
    close(result.meanChange, result.byQuery[0].change);
    return result;
  },
  explanation() {
    const model = train();
    const explanation = explainCandidate(model, [2, 1]);
    close(explanation.contributions.reduce((sum, row) => sum + row.contribution, 0), explanation.score);
    close(explanation.score, rankQuery(model, query)[0].score);
    return explanation;
  },
  importance() {
    const result = summarizeFeatures(train());
    close(result.find(({ name }) => name === 'signal').share, 1);
    close(result.find(({ name }) => name === 'flat').share, 0);
    close(result.reduce((sum, row) => sum + row.share, 0), 1);
    return result;
  },
  ties() {
    const inputs = [{ ...query, items: query.items.map((item) => ({ ...item, grade: 0 })) }];
    const model = trainRanking(inputs, schema, options);
    const ordered = rankQuery(model, inputs[0]);
    assert.deepEqual(ordered.map(({ id }) => id), inputs[0].items.map(({ id }) => id));
    const result = evaluateRanking(model, inputs);
    assert.equal(result.mean, null);
    assert.equal(result.included, 0);
    assert.throws(() => trainRanking([query, query], schema, options), RangeError);
    return result;
  },
  round() {
    // Two queries share content A; each board has depth 2. Scores drive the
    // joint arrangement; grades drive the end-of-round relevance review.
    const round = {
      roundId: 'demo-round',
      queries: [
        { id: 'q1', depth: 2, candidates: [
          { id: 'q1-a', contentId: 'A', score: 10, grade: 3 },
          { id: 'q1-b', contentId: 'B', score: 8, grade: 2 },
          { id: 'q1-c', contentId: 'C', score: 1, grade: 0 },
        ] },
        { id: 'q2', depth: 2, candidates: [
          { id: 'q2-a', contentId: 'A', score: 9, grade: 3 },
          { id: 'q2-d', contentId: 'D', score: 7, grade: 1 },
          { id: 'q2-e', contentId: 'E', score: 6, grade: 1 },
        ] },
      ],
    };
    const discount1 = 1 / Math.log2(3);

    const initial = planRound(round);
    assert.equal(initial.filledCount, 4);
    assert.deepEqual(initial.slots.map((slot) => slot.assignment?.contentId ?? null), ['A', 'B', 'D', 'E']);
    close(initial.scoreTotal, 10 + 8 * discount1 + 7 + 6 * discount1);

    // A valid receipt set, presented as one group vs one receipt per group
    // vs reversed order: the final arrangement must be identical.
    const receipts = [
      { queryId: 'q1', position: 0, contentId: 'A' },
      { queryId: 'q2', position: 0, contentId: 'D' },
    ];
    const summarize = (plan) => JSON.stringify({
      board: plan.slots.map((slot) => [slot.key, slot.assignment?.contentId ?? null, slot.locked]),
      witness: plan.witness ? plan.witness.positions.map((p) => p.key) : null,
      scoreTotal: plan.scoreTotal,
      quality: plan.quality.value,
    });
    const whole = runRoundBatches(round, [receipts]);
    const split = runRoundBatches(round, receipts.map((receipt) => [receipt]));
    const reversed = runRoundBatches(round, [...receipts].reverse().map((receipt) => [receipt]));
    assert.equal(whole.ok, true);
    assert.equal(summarize(split.plan), summarize(whole.plan));
    assert.equal(summarize(reversed.plan), summarize(whole.plan));
    assert.deepEqual(whole.plan.slots.map((slot) => slot.assignment?.contentId ?? null), ['A', 'B', 'D', 'E']);
    close(whole.quality.denominator, 7 + 3 + discount1);
    close(whole.quality.value, (8 + 4 * discount1) / (10 + discount1));

    // An illegal mixed group is reported and the previous valid plan stays.
    const session = createRoundSession(round);
    const beforeConflict = summarize(session.getPlan());
    const conflict = session.submit([
      { queryId: 'q1', position: 0, contentId: 'B' },
      { queryId: 'q2', position: 1, contentId: 'GHOST' },
      { queryId: 'q2', position: 1, contentId: 'D' },
    ]);
    assert.equal(conflict.ok, false);
    assert.ok(conflict.conflicts.some((item) => item.code === 'position_conflict'));
    assert.ok(conflict.conflicts.some((item) => item.code === 'unknown_candidate'));
    assert.equal(summarize(session.getPlan()), beforeConflict);

    // Scarcity after locks yields the minimum Hall witness: q2#0 has no
    // still-usable distinct content once A is locked at q1#0.
    const scarce = {
      queries: [
        { id: 'q1', depth: 2, candidates: [
          { contentId: 'A', score: 1, grade: 1 }, { contentId: 'B', score: 1, grade: 1 },
        ] },
        { id: 'q2', depth: 1, candidates: [{ contentId: 'A', score: 1, grade: 1 }] },
      ],
    };
    const witnessed = runRoundBatches(scarce, [[{ queryId: 'q1', position: 0, contentId: 'A' }]]);
    assert.equal(witnessed.plan.witness.positionCount, 1);
    assert.deepEqual(witnessed.plan.witness.positions.map((p) => p.key), ['q2#0']);
    assert.deepEqual(witnessed.plan.witness.contents, []);

    return {
      initialBoard: initial.slots.map((slot) => ({ position: slot.key, content: slot.assignment?.contentId ?? null, scoreWeight: slot.assignment?.weight ?? 0 })),
      initialScoreTotal: initial.scoreTotal,
      lockedBoard: whole.plan.slots.map((slot) => ({ position: slot.key, content: slot.assignment?.contentId ?? null, locked: slot.locked })),
      batchInvariant: true,
      conflictCodes: conflict.conflicts.map((item) => item.code),
      finalQuality: { value: whole.quality.value, numerator: whole.quality.numerator, denominator: whole.quality.denominator },
      vacancyWitness: witnessed.plan.witness,
    };
  },
};

const selected = process.argv[2] ?? 'all';
const names = selected === 'all' ? Object.keys(workflows) : [selected];
for (const name of names) {
  if (!Object.hasOwn(workflows, name)) throw new Error(`Unknown workflow: ${name}`);
  console.log(JSON.stringify({ workflow: name, result: workflows[name]() }));
}
