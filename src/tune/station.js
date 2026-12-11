import { rankedIndices } from '../objective/order.js';
import { ensembleScore } from '../boost/score.js';
import { settingKey, completeSetting, applySetting, settingChanges } from './settings.js';

// A station keeps the raw feature vectors locally and only ever releases
// model scores, ranks and target attainment. Re-sending an identical
// evaluation cannot add evidence; the station returns the stored record.
export function createStation(registry) {
  const ledger = new Map();
  const actualBatches = new Map();

  const recordKey = (batchId, queryId, key) => `${batchId} ${queryId} ${key}`;

  const evaluate = (batchId, queryId, setting) => {
    const batch = registry.batches.get(batchId);
    if (!batch) throw new RangeError(`Unknown reading batch: ${batchId}`);
    const query = registry.queries.get(queryId);
    if (!query) throw new RangeError(`Unknown query: ${queryId}`);
    if (batch.query !== queryId) throw new RangeError(`Batch ${batchId} does not belong to query ${queryId}`);
    const component = registry.componentOf.get(queryId);
    const full = completeSetting(registry, component, setting);
    const key = settingKey(component, full);
    const stored = ledger.get(recordKey(batchId, queryId, key));
    if (stored) return { record: stored, duplicate: true };

    const entries = Object.entries(batch.readings).map(([id, vector]) => ({
      id,
      features: applySetting(registry, vector, full),
    }));
    if (!entries.some((entry) => entry.id === query.target)) {
      throw new RangeError(`Target candidate ${query.target} missing from batch ${batchId}`);
    }
    const scores = entries.map((entry) => ensembleScore(registry.model.trees, registry.model.rate, entry.features));
    // rankedIndices sorts by descending score and keeps the original candidate
    // order on ties, so ranking is stable and reproducible centrally.
    const order = rankedIndices(scores);
    const positions = new Map(order.map((index, rank) => [entries[index].id, rank]));
    const ranking = order.map((index) => ({ id: entries[index].id, score: scores[index] }));
    const targetRank = positions.get(query.target);
    const record = Object.freeze({
      station: registry.station,
      batch: batchId,
      query: queryId,
      component: component.id,
      setting: { ...full },
      settingKey: key,
      target: query.target,
      cutoff: query.cutoff,
      targetScore: scores[targetRank],
      targetRank: targetRank + 1,
      qualified: targetRank < query.cutoff,
      ranking: Object.freeze(ranking),
    });
    ledger.set(recordKey(batchId, queryId, key), record);
    return { record, duplicate: false };
  };

  // Batch handoff: several (batch, query, setting) evaluations together with
  // the change evidence the aggregator needs to account cost without raw data.
  const evaluateHandoff = (jobs) => {
    if (!Array.isArray(jobs)) throw new RangeError('Handoff must list evaluation jobs');
    const evaluations = jobs.map((job) => {
      const { record, duplicate } = evaluate(job.batch, job.query, job.setting);
      const component = registry.componentOf.get(record.query);
      const changes = settingChanges(registry, component, record.setting);
      return Object.freeze({
        record,
        duplicate,
        cost: changes.cost,
        changes: Object.freeze(changes.charged.map(({ item, records }) =>
          Object.freeze({ item: item.item, cost: item.cost, records: Object.freeze(records.map((row) => Object.freeze({ ...row }))) }))),
      });
    });
    return Object.freeze({ station: registry.station, evaluations: Object.freeze(evaluations) });
  };

  // Actual readings arrive as a separate batch. They are never rewritten to
  // look like the decided setting: we score the real vectors, compare against
  // the prediction recorded for that batch/query/setting, then find the
  // minimum-cost correction.
  const ingestActual = (batchInput) => {
    if (batchInput === null || typeof batchInput !== 'object') throw new RangeError('Actual batch must be an object');
    const { id, base, query: queryId, readings, decided } = batchInput;
    if (typeof id !== 'string' || !id) throw new RangeError('Actual batch id must be a non-empty string');
    if (typeof base !== 'string' || !registry.batches.has(base)) throw new RangeError(`Unknown baseline batch: ${base}`);
    const query = registry.queries.get(queryId);
    if (!query) throw new RangeError(`Unknown query: ${queryId}`);
    if (registry.batches.get(base).query !== queryId) throw new RangeError(`Baseline ${base} does not belong to query ${queryId}`);
    if (readings === null || typeof readings !== 'object' || Array.isArray(readings) || !Object.keys(readings).length) {
      throw new RangeError('Actual readings must be a non-empty object keyed by candidate id');
    }
    const component = registry.componentOf.get(queryId);
    const fullDecided = completeSetting(registry, component, decided);
    for (const [candidateId, vector] of Object.entries(readings)) {
      if (!Array.isArray(vector) || vector.length !== registry.width) {
        throw new RangeError(`Actual reading for ${candidateId} must match model schema width`);
      }
      if (vector.some((value) => value !== null && (typeof value !== 'number' || !Number.isFinite(value)))) {
        throw new RangeError(`Actual reading for ${candidateId} must contain null or finite numbers`);
      }
    }

    const entries = Object.entries(readings).map(([candidateId, vector]) => ({ id: candidateId, features: [...vector] }));
    if (!entries.some((entry) => entry.id === query.target)) {
      throw new RangeError(`Target candidate ${query.target} missing from actual batch ${id}`);
    }
    const scores = entries.map((entry) => ensembleScore(registry.model.trees, registry.model.rate, entry.features));
    const order = rankedIndices(scores);
    const positions = new Map(order.map((index, rank) => [entries[index].id, rank]));
    const ranking = Object.freeze(order.map((index) => ({ id: entries[index].id, score: scores[index] })));
    const targetRank = positions.get(query.target);

    const predicted = ledger.get(recordKey(base, queryId, settingKey(component, fullDecided)));
    const deviations = [];
    for (const name of component.items) {
      const item = registry.items[registry.itemIndex.get(name)];
      const wanted = fullDecided[name];
      for (const entry of entries) {
        const observed = entry.features[item.featureIndex];
        if (observed !== wanted) {
          deviations.push({ item: name, candidate: entry.id, expected: wanted, observed });
        }
      }
    }
    const actual = Object.freeze({
      station: registry.station,
      actualBatch: id,
      baseline: base,
      query: queryId,
      component: component.id,
      decided: { ...fullDecided },
      target: query.target,
      cutoff: query.cutoff,
      // Snapshot retained for local correction; the aggregator never receives it.
      readings: Object.freeze(Object.fromEntries(entries.map((entry) => [entry.id, Object.freeze([...entry.features])]))),
      targetScore: scores[targetRank],
      targetRank: targetRank + 1,
      qualified: targetRank < query.cutoff,
      predicted: predicted ? Object.freeze({
        targetScore: predicted.targetScore,
        targetRank: predicted.targetRank,
        qualified: predicted.qualified,
      }) : null,
      scoreMatchesPrediction: predicted ? scores[targetRank] === predicted.targetScore : null,
      rankMatchesPrediction: predicted ? targetRank + 1 === predicted.targetRank : null,
      deviations: Object.freeze(deviations.map((row) => Object.freeze({ ...row }))),
      ranking,
    });
    actualBatches.set(id, actual);
    return actual;
  };

  return Object.freeze({
    registry,
    evaluate: (batch, query, setting) => evaluate(batch, query, setting).record,
    evaluateHandoff,
    ingestActual,
    actual: (id) => actualBatches.get(id),
  });
}
