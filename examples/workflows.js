import assert from 'node:assert/strict';

function close(value, expected, tolerance = 1e-8) {
  assert.ok(Math.abs(value - expected) <= tolerance, `Expected ${value} within ${tolerance} of ${expected}`);
}

import { trainRanking, rankQuery, evaluateRanking, compareRankers, explainCandidate, summarizeFeatures } from '../src/index.js';
import { runReviewScenario } from './review-scenario.js';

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
  review() {
    return runReviewScenario();
  },
};

const selected = process.argv[2] ?? 'all';
const names = selected === 'all' ? Object.keys(workflows) : [selected];
for (const name of names) {
  if (!Object.hasOwn(workflows, name)) throw new Error(`Unknown workflow: ${name}`);
  console.log(JSON.stringify({ workflow: name, result: workflows[name]() }));
}
