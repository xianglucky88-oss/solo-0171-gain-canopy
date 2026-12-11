import { rankedIndices } from '../objective/order.js';
import { ensembleScore } from '../boost/score.js';
import { enumerateSettings, settingKey, applySetting, settingChanges } from './settings.js';

function withinTolerance(observed, expected, absoluteTolerance, relativeTolerance) {
  if (!Number.isFinite(observed) || !Number.isFinite(expected)) return false;
  const absolute = Math.abs(observed - expected) <= absoluteTolerance;
  const relative = Math.abs(observed - expected) <= relativeTolerance * Math.max(Math.abs(observed), Math.abs(expected));
  return absolute || relative;
}

// The aggregator never sees raw feature vectors. It stores station conclusions
// keyed by reading batch, query and complete setting, rejects re-sent evidence
// that adds nothing, and keeps conflict provenance while retaining the latest
// valid conclusion.
export function createAggregator(registry, tolerance = {}) {
  const { absolute = 1e-9, relative = 1e-9 } = tolerance;
  if (!(Number.isFinite(absolute) && absolute >= 0 && Number.isFinite(relative) && relative >= 0)) {
    throw new RangeError('Tolerances must be finite non-negative numbers');
  }

  const records = new Map(); // key -> record
  const conflicts = [];
  const rejected = [];

  const keyOf = (batchId, queryId, key) => `${batchId} ${queryId} ${key}`;

  const flag = (list, entry) => {
    list.push(Object.freeze({ ...entry }));
  };

  const ingest = (handoff) => {
    if (handoff === null || typeof handoff !== 'object' || !Array.isArray(handoff.evaluations)) {
      throw new RangeError('Invalid handoff envelope');
    }
    const accepted = [];
    let duplicates = 0;
    let newConflicts = 0;
    let newRejected = 0;
    for (const wrapper of handoff.evaluations) {
      const record = wrapper?.record;
      if (!record || typeof record !== 'object') {
        flag(rejected, { reason: 'malformed-evaluation', source: handoff.station ?? null });
        newRejected += 1;
        continue;
      }
      const { batch: batchId, query: queryId, settingKey: key, station } = record;
      const batch = registry.batches.get(batchId);
      const query = registry.queries.get(queryId);
      if (!batch || !query || batch.query !== queryId) {
        flag(rejected, { reason: 'batch-or-query-mismatch', batch: batchId, query: queryId, source: station ?? handoff.station });
        newRejected += 1;
        continue;
      }
      if (station !== registry.station || handoff.station !== registry.station) {
        flag(rejected, { reason: 'foreign-source', batch: batchId, query: queryId, source: station ?? handoff.station });
        newRejected += 1;
        continue;
      }
      const component = registry.componentOf.get(queryId);
      const expectedKey = (() => {
        try { return settingKey(component, record.setting); } catch { return null; }
      })();
      if (key !== expectedKey || component.id !== record.component) {
        flag(rejected, { reason: 'setting-mismatch', batch: batchId, query: queryId, source: station });
        newRejected += 1;
        continue;
      }

      const lookupKey = keyOf(batchId, queryId, key);
      if (records.has(lookupKey)) {
        const previous = records.get(lookupKey);
        const same = JSON.stringify(previous.ranking) === JSON.stringify(record.ranking)
          && previous.targetRank === record.targetRank
          && previous.qualified === record.qualified
          && previous.targetScore === record.targetScore;
        if (!same) {
          // Content conflict: keep the newest valid conclusion but preserve
          // the source of both and never let the re-send grow the evidence.
          conflicts.push(Object.freeze({
            reason: 'content-conflict',
            batch: batchId,
            query: queryId,
            settingKey: key,
            sources: Object.freeze([previous.station, station]),
            previous: Object.freeze({ targetScore: previous.targetScore, targetRank: previous.targetRank, qualified: previous.qualified }),
            incoming: Object.freeze({ targetScore: record.targetScore, targetRank: record.targetRank, qualified: record.qualified }),
          }));
          newConflicts += 1;
          records.set(lookupKey, Object.freeze(record));
        }
        duplicates += 1;
        continue;
      }
      records.set(lookupKey, Object.freeze(record));
      accepted.push(lookupKey);
    }
    return Object.freeze({ accepted: accepted.length, duplicates, conflicts: newConflicts, rejected: newRejected });
  };

  const lookup = (batchId, queryId, setting) => {
    const batch = registry.batches.get(batchId);
    const query = registry.queries.get(queryId);
    if (!batch) throw new RangeError(`Unknown reading batch: ${batchId}`);
    if (!query) throw new RangeError(`Unknown query: ${queryId}`);
    if (batch.query !== queryId) throw new RangeError(`Batch ${batchId} does not belong to query ${queryId}`);
    const component = registry.componentOf.get(queryId);
    const key = settingKey(component, setting);
    const stored = records.get(keyOf(batchId, queryId, key));
    if (!stored) return null;
    return {
      score: stored.targetScore,
      rank: stored.targetRank,
      qualified: stored.qualified,
      ranking: stored.ranking,
      source: stored.station,
    };
  };

  // Central reference: rebuild the exact ranking from the complete local
  // records under the same reading and setting, then compare attribution,
  // rank, attainment and (within the caller's tolerances) every finite score.
  const centralReference = (batchId, queryId, setting) => {
    const batch = registry.batches.get(batchId);
    const query = registry.queries.get(queryId);
    if (!batch || !query || batch.query !== queryId) throw new RangeError('Batch/query mismatch');
    const component = registry.componentOf.get(queryId);
    const entries = Object.entries(batch.readings).map(([id, vector]) => ({
      id,
      features: applySetting(registry, vector, setting),
    }));
    const scores = entries.map((entry) => ensembleScore(registry.model.trees, registry.model.rate, entry.features));
    const order = rankedIndices(scores);
    return {
      query,
      ranking: order.map((index) => ({ id: entries[index].id, score: scores[index] })),
      targetRank: order.findIndex((index) => entries[index].id === query.target) + 1,
    };
  };

  const verify = (batchId, queryId, setting) => {
    const batch = registry.batches.get(batchId);
    const query = registry.queries.get(queryId);
    if (!batch || !query || batch.query !== queryId) throw new RangeError('Batch/query mismatch');
    const component = registry.componentOf.get(queryId);
    const key = settingKey(component, setting);
    const stored = records.get(keyOf(batchId, queryId, key));
    if (!stored) return { status: 'missing' };
    const reference = centralReference(batchId, queryId, setting);
    const mismatches = [];
    if (stored.ranking.length !== reference.ranking.length) {
      mismatches.push({ kind: 'attribution', detail: 'candidate count differs' });
    }
    const length = Math.min(stored.ranking.length, reference.ranking.length);
    for (let rank = 0; rank < length; rank += 1) {
      const observed = stored.ranking[rank];
      const expected = reference.ranking[rank];
      if (observed.id !== expected.id) {
        mismatches.push({ kind: 'attribution', rank: rank + 1, observed: observed.id, expected: expected.id });
      }
      if (!withinTolerance(observed.score, expected.score, absolute, relative)) {
        mismatches.push({ kind: 'score', id: expected.id, observed: observed.score, expected: expected.score });
      }
    }
    if (stored.targetRank !== reference.targetRank) {
      mismatches.push({ kind: 'rank', target: query.target, observed: stored.targetRank, expected: reference.targetRank });
    }
    const expectedQualified = reference.targetRank <= query.cutoff;
    if (stored.qualified !== expectedQualified) {
      mismatches.push({ kind: 'qualification', target: query.target, observed: stored.qualified, expected: expectedQualified });
    }
    return {
      status: mismatches.length ? 'conflict' : 'consistent',
      mismatches: Object.freeze(mismatches.map((row) => Object.freeze({ ...row }))),
      reference: Object.freeze(reference.ranking),
    };
  };

  // A component can only be decided once every registered query of the
  // component has an evaluation for every complete setting on every one of
  // its baseline batches. Anything less is reported as insufficient.
  const finalize = (componentId) => {
    const component = registry.components.find((entry) => entry.id === componentId);
    if (!component) throw new RangeError(`Unknown component: ${componentId}`);
    const allSettings = enumerateSettings(registry, component);
    const missing = [];
    const evidence = new Set();
    const feasibility = new Map();
    for (const setting of allSettings) {
      const key = settingKey(component, setting);
      let feasible = true;
      for (const queryId of component.queries) {
        for (const batch of registry.batches.values()) {
          if (batch.query !== queryId) continue;
          const lookupKey = keyOf(batch.id, queryId, key);
          const stored = records.get(lookupKey);
          if (!stored) {
            feasible = false;
            missing.push({ batch: batch.id, query: queryId, settingKey: key });
            continue;
          }
          evidence.add(lookupKey);
          if (!stored.qualified) feasible = false;
        }
      }
      feasibility.set(key, feasible);
    }
    if (missing.length) {
      return Object.freeze({
        component: componentId,
        status: 'insufficient',
        missing: Object.freeze(missing.map((row) => Object.freeze({ ...row }))),
      });
    }
    const feasibleSettings = allSettings.filter((setting) => feasibility.get(settingKey(component, setting)));
    if (!feasibleSettings.length) {
      return Object.freeze({ component: componentId, status: 'infeasible', queries: component.queries });
    }
    // Enumeration order already breaks ties: the first minimum encountered is
    // the earliest setting in registered item/value order.
    let best = null;
    let bestCost = Number.POSITIVE_INFINITY;
    for (const setting of feasibleSettings) {
      // Cost is recomputed directly from the registered change definition so
      // it never depends on a station's self-reported number.
      const computed = settingChanges(registry, component, setting);
      if (computed.cost < bestCost) {
        bestCost = computed.cost;
        best = setting;
      }
    }
    const changes = settingChanges(registry, component, best);
    return Object.freeze({
      component: componentId,
      status: 'decided',
      setting: Object.freeze({ ...best }),
      cost: bestCost,
      evidenceCount: evidence.size,
      changedItems: Object.freeze(changes.charged.map(({ item, records }) =>
        Object.freeze({ item: item.item, cost: item.cost, recordCount: records.length }))),
    });
  };

  return Object.freeze({
    registry,
    tolerance: Object.freeze({ absolute, relative }),
    ingest,
    lookup,
    verify,
    finalize,
    conflicts: () => Object.freeze(conflicts.map((row) => row)),
    rejected: () => Object.freeze(rejected.map((row) => row)),
  });
}
