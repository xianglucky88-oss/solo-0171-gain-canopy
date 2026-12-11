import assert from 'node:assert/strict';

import {
  trainRanking,
  createRegistry,
  createStation,
  createAggregator,
  minimumCorrection,
  enumerateSettings,
} from '../src/index.js';

// One trained ranking tree shared by every station. The model ranks mostly on
// feature f0; equalized f0 produces ties that keep the original candidate
// order, which lets the demo assert stable tie handling explicitly.
const schema = ['f0', 'f1', 'f2'];
const trained = trainRanking(
  Array.from({ length: 8 }, (_, g) => ({
    id: `g${g}`,
    items: [
      { id: 'a', features: [0 + g, 7, 0], grade: 0 },
      { id: 'b', features: [40 + g, 3, 4], grade: 1 },
      { id: 'c', features: [80 + g, 9, 8], grade: 2 },
      { id: 'd', features: [120 + g, 1, 12], grade: 3 },
    ],
  })),
  schema,
  { rounds: 9, depth: 3, minLeaf: 2, cutoff: 3 },
);

// Registered vocabulary. Two components: knobF0/knobF1 are shared by q1 and
// q3, while knobF2 belongs to q2 alone and can therefore be published
// independently. Costs are non-negative; legal values are finite and finite.
const registration = {
  station: 'station-A',
  items: [
    { item: 'knobF0', feature: 'f0', values: [50, 100], cost: 10 },
    { item: 'knobF1', feature: 'f1', values: [0, 2, 5], cost: 3 },
    { item: 'knobF2', feature: 'f2', values: [0, 20], cost: 2 },
  ],
  queries: [
    { id: 'q1', target: 't1', cutoff: 3, items: ['knobF0', 'knobF1'] },
    { id: 'q3', target: 't3', cutoff: 2, items: ['knobF0', 'knobF1'] },
    { id: 'q2', target: 't2', cutoff: 1, items: ['knobF2'] },
  ],
  batches: [
    {
      id: 'base-q1',
      query: 'q1',
      readings: {
        t1: [0, 5, 6],
        r1: [120, 5, 6],
        r2: [100, 5, 6],
        r3: [90, 5, 6],
      },
    },
    {
      id: 'base-q3',
      query: 'q3',
      readings: {
        t3: [10, 5, 6],
        s1: [110, 5, 6],
        s2: [70, 5, 6],
      },
    },
    {
      id: 'base-q2',
      query: 'q2',
      readings: {
        u1: [60, 4, 6],
        t2: [60, 4, 6],
      },
    },
  ],
};

const registry = createRegistry(trained, registration);
const station = createStation(registry);
const aggregator = createAggregator(registry, { absolute: 1e-9, relative: 1e-9 });

// Evaluate every complete setting of every query from the complete local
// records and hand the batches to the aggregator in chunks.
function fullHandoff() {
  const jobs = [];
  for (const component of registry.components) {
    for (const setting of enumerateSettings(registry, component)) {
      for (const queryId of component.queries) {
        const batch = [...registry.batches.values()].find((entry) => entry.query === queryId);
        jobs.push({ batch: batch.id, query: queryId, setting });
      }
    }
  }
  const first = station.evaluateHandoff(jobs.slice(0, 6));
  const second = station.evaluateHandoff(jobs.slice(6));
  aggregator.ingest(first);
  aggregator.ingest(second);
  return jobs.length;
}

const workflows = {
  // Full lifecycle: registration -> local evaluations -> handoff -> central
  // consistency -> lowest-cost shared decision.
  tuning() {
    const jobCount = fullHandoff();
    const component = registry.components.find((entry) => entry.items.includes('knobF0'));

    // Lookup by reading batch, query and complete setting.
    const found = aggregator.lookup('base-q1', 'q1', { knobF0: 100, knobF1: 5 });
    assert.equal(found.rank, 1);
    assert.equal(found.qualified, true);
    assert.equal(found.ranking[0].id, 't1');
    assert.equal(found.source, 'station-A');

    // Central ranking with the same readings and setting must agree on
    // attribution, rank, attainment and toleranced scores.
    const check = aggregator.verify('base-q1', 'q1', { knobF0: 100, knobF1: 5 });
    assert.equal(check.status, 'consistent');
    assert.deepEqual(check.reference.map((row) => row.id), found.ranking.map((row) => row.id));

    const decision = aggregator.finalize(component.id);
    assert.equal(decision.status, 'decided');
    // Both f0=50 and f0=100 qualify on q1; f1=5 already matches every record,
    // so the cheapest change is the single f0 rewrite, cost 10. Registered
    // value order (50 before 100) breaks the tie.
    assert.equal(decision.cost, 10);
    assert.deepEqual(decision.setting, { knobF0: 50, knobF1: 5 });
    assert.deepEqual(decision.changedItems.map((row) => row.item), ['knobF0']);
    return { jobCount, decision, sample: found };
  },

  // Re-sending the identical evaluation cannot grow the evidence base.
  resend() {
    fullHandoff();
    const before = aggregator.lookup('base-q1', 'q1', { knobF0: 100, knobF1: 5 });
    const repeat = station.evaluateHandoff([
      { batch: 'base-q1', query: 'q1', setting: { knobF0: 100, knobF1: 5 } },
    ]);
    assert.equal(repeat.evaluations[0].duplicate, true);
    const summary = aggregator.ingest(repeat);
    assert.equal(summary.duplicates, 1);
    assert.equal(summary.accepted, 0);
    const after = aggregator.lookup('base-q1', 'q1', { knobF0: 100, knobF1: 5 });
    assert.deepEqual(after.ranking, before.ranking);
    return summary;
  },

  // A conflicting re-send is surfaced with provenance; the latest valid
  // conclusion is retained while the earlier one is preserved in conflicts.
  conflict() {
    fullHandoff();
    const honest = station.evaluate('base-q3', 'q3', { knobF0: 50, knobF1: 0 });
    const tampered = {
      ...honest,
      targetRank: 2,
      qualified: false,
      ranking: [...honest.ranking].reverse(),
    };
    const summary = aggregator.ingest({
      station: 'station-A',
      evaluations: [{ record: tampered, cost: 0, changes: [] }],
    });
    assert.equal(summary.conflicts, 1);
    const flagged = aggregator.conflicts()[0];
    assert.equal(flagged.batch, 'base-q3');
    assert.deepEqual(flagged.sources, ['station-A', 'station-A']);
    // Latest valid conclusion wins.
    assert.equal(aggregator.lookup('base-q3', 'q3', { knobF0: 50, knobF1: 0 }).rank, 2);
    // Central verification against the real readings exposes the tampering.
    assert.equal(aggregator.verify('base-q3', 'q3', { knobF0: 50, knobF1: 0 }).status, 'conflict');
    return { summary, flaggedReason: flagged.reason };
  },

  // A record whose reading batch does not match its query is rejected with
  // its source named; no evidence is stored.
  mismatch() {
    fullHandoff();
    const foreign = station.evaluate('base-q1', 'q1', { knobF0: 50, knobF1: 5 });
    const relabeled = { ...foreign, query: 'q3', settingKey: 'forged' };
    const summary = aggregator.ingest({
      station: 'station-A',
      evaluations: [{ record: relabeled, cost: 0, changes: [] }],
    });
    assert.equal(summary.rejected, 1);
    assert.equal(aggregator.rejected()[0].reason, 'batch-or-query-mismatch');
    return summary;
  },

  // Finalization is refused until enough evidence exists to determine the
  // whole component optimum or prove it has no solution.
  insufficient() {
    const fresh = createAggregator(createRegistry(trained, registration));
    const component = registry.components.find((entry) => entry.items.includes('knobF0'));
    fresh.ingest(station.evaluateHandoff([
      { batch: 'base-q1', query: 'q1', setting: { knobF0: 50, knobF1: 5 } },
    ]));
    const verdict = fresh.finalize(component.id);
    assert.equal(verdict.status, 'insufficient');
    assert.ok(verdict.missing.length > 0);
    return verdict;
  },

  // When no setting can put every target inside its cutoff, the component is
  // declared infeasible rather than picking a partial winner.
  infeasible() {
    fullHandoff();
    const component = registry.components.find((entry) => entry.items.includes('knobF2'));
    const verdict = aggregator.finalize(component.id);
    assert.equal(verdict.status, 'infeasible');
    // Rival u1 precedes target t2 in the stable order at every f2 value.
    const atZero = aggregator.lookup('base-q2', 'q2', { knobF2: 0 });
    const atTwenty = aggregator.lookup('base-q2', 'q2', { knobF2: 20 });
    assert.equal(atZero.qualified, false);
    assert.equal(atTwenty.qualified, false);
    return verdict;
  },

  // Actual readings arrive as their own batch. Deviations from the decided
  // setting are enumerated, target attainment is re-checked against the
  // prediction, then the minimum-cost correction is computed from the real
  // records (even when one item reads differently across candidates).
  actual() {
    fullHandoff();
    const component = registry.components.find((entry) => entry.items.includes('knobF0'));
    const decided = aggregator.finalize(component.id).setting;
    const actual = station.ingestActual({
      id: 'actual-q1',
      base: 'base-q1',
      query: 'q1',
      decided,
      readings: {
        t1: [0, 5, 6], // f0 drifted back to the baseline value
        r1: [50, 5, 6],
        r2: [50, 5, 6],
        r3: [50, 5, 6],
      },
    });
    assert.equal(actual.qualified, false);
    assert.equal(actual.rankMatchesPrediction, false);
    assert.ok(actual.deviations.some((row) => row.item === 'knobF0' && row.candidate === 't1'));

    const correction = minimumCorrection(registry, actual);
    assert.equal(correction.status, 'decided');
    assert.equal(correction.qualified, true);
    assert.equal(correction.cost, 10);
    assert.equal(correction.setting.knobF0, 50);
    return { actual: { rank: actual.targetRank, qualified: actual.qualified, deviations: actual.deviations }, correction: { cost: correction.cost, setting: correction.setting } };
  },

  // Components with disjoint tunable items are independent: the single-item
  // component can be published even though the shared component is larger.
  independent() {
    const ids = registry.components.map((component) => component.id);
    assert.equal(new Set(ids).size, ids.length);
    const lone = registry.components.find((component) => component.items.length === 1);
    const shared = registry.components.find((component) => component.items.length === 2);
    assert.deepEqual(lone.items, ['knobF2']);
    assert.deepEqual([...shared.queries].sort(), ['q1', 'q3']);
    return { components: registry.components.map((component) => ({ id: component.id, queries: component.queries, items: component.items })) };
  },
};

const selected = process.argv[2] ?? 'all';
const names = selected === 'all' ? Object.keys(workflows) : [selected];
for (const name of names) {
  if (!Object.hasOwn(workflows, name)) throw new Error(`Unknown workflow: ${name}`);
  console.log(JSON.stringify({ workflow: name, result: workflows[name]() }));
}
