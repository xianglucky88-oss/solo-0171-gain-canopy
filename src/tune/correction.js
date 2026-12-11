import { rankedIndices } from '../objective/order.js';
import { ensembleScore } from '../boost/score.js';
import { enumerateSettings, settingKey, applySetting, settingChanges } from './settings.js';

// Correction works from a separate actual-reading batch. Every complete
// setting is scored over the real (unmodified) local records. Among settings
// that put the target back inside the registered cutoff, the cheapest one wins,
// with registered item/value order as the deterministic tie-break.
export function minimumCorrection(registry, actual) {
  if (actual === null || typeof actual !== 'object' || !actual.actualBatch) {
    throw new RangeError('An ingested actual batch is required');
  }
  const component = registry.components.find((entry) => entry.id === actual.component);
  if (!component) throw new RangeError(`Unknown component ${actual.component}`);
  const query = registry.queries.get(actual.query);

  // The station's ingestActual keeps the raw actual vectors private in this
  // snapshot; the aggregator never receives them.
  const readings = actual.readings;
  if (!readings || typeof readings !== 'object') throw new RangeError('Actual batch snapshot missing readings');

  const evaluateOn = (setting) => {
    const entries = Object.entries(readings).map(([id, vector]) => ({
      id,
      features: applySetting(registry, vector, setting),
    }));
    const scores = entries.map((entry) => ensembleScore(registry.model.trees, registry.model.rate, entry.features));
    const order = rankedIndices(scores);
    const targetIndex = order.findIndex((index) => entries[index].id === query.target);
    return {
      ranking: Object.freeze(order.map((index) => ({ id: entries[index].id, score: scores[index] }))),
      targetRank: targetIndex + 1,
      qualified: targetIndex >= 0 && targetIndex < query.cutoff,
      targetScore: targetIndex >= 0 ? scores[targetIndex] : null,
    };
  };

  // Recompute correction cost against the actual readings: an item is charged
  // once when any actual record differs from the value the setting pins.
  const correctionCost = (setting) => {
    let cost = 0;
    const changed = [];
    for (const name of component.items) {
      const item = registry.items[registry.itemIndex.get(name)];
      const wanted = setting[name];
      let touched = 0;
      for (const vector of Object.values(readings)) {
        if (vector[item.featureIndex] !== wanted) touched += 1;
      }
      if (touched) {
        cost += item.cost;
        changed.push({ item: name, cost: item.cost, recordCount: touched });
      }
    }
    return { cost, changed };
  };

  const allSettings = enumerateSettings(registry, component);
  let best = null;
  let bestCost = Number.POSITIVE_INFINITY;
  const considered = [];
  for (const setting of allSettings) {
    const outcome = evaluateOn(setting);
    const { cost, changed } = correctionCost(setting);
    considered.push(Object.freeze({
      settingKey: settingKey(component, setting),
      qualified: outcome.qualified,
      cost,
      targetRank: outcome.targetRank,
    }));
    if (outcome.qualified && cost < bestCost) {
      bestCost = cost;
      best = { setting, outcome, changed };
    }
  }
  if (!best) {
    return Object.freeze({
      component: component.id,
      actualBatch: actual.actualBatch,
      query: actual.query,
      status: 'infeasible',
      considered: Object.freeze(considered),
    });
  }
  return Object.freeze({
    component: component.id,
    actualBatch: actual.actualBatch,
    query: actual.query,
    status: 'decided',
    setting: Object.freeze({ ...best.setting }),
    cost: bestCost,
    targetRank: best.outcome.targetRank,
    targetScore: best.outcome.targetScore,
    qualified: true,
    changedItems: Object.freeze(best.changed.map((row) => Object.freeze({ ...row }))),
    ranking: best.outcome.ranking,
    considered: Object.freeze(considered),
  });
}
