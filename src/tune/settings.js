// Shared settings are keyed by registered tunable item id. A complete setting
// assigns every item of a component one of its finite legal values. Enumeration
// follows the registered item order and, within an item, the registered legal
// value order (the last item varies fastest), so ties have a deterministic
// "first" setting.

export function settingKey(component, setting) {
  const values = component.items.map((name) => setting[name]);
  return JSON.stringify(values);
}

export function legalValue(registry, name, value) {
  const item = registry.items[registry.itemIndex.get(name)];
  if (!item) return false;
  return item.values.includes(value);
}

export function completeSetting(registry, component, partial) {
  if (partial === null || typeof partial !== 'object') throw new RangeError('Setting must map tunable items to values');
  const setting = {};
  for (const name of component.items) {
    if (!Object.hasOwn(partial, name)) throw new RangeError(`Incomplete setting: missing ${name}`);
    const value = partial[name];
    if (!legalValue(registry, name, value)) throw new RangeError(`Illegal value for ${name}`);
    setting[name] = value;
  }
  for (const name of Object.keys(partial)) {
    if (!component.items.includes(name)) throw new RangeError(`Item ${name} does not belong to component ${component.id}`);
  }
  return Object.freeze(setting);
}

// Cartesian product in registered item / value order. The last registered
// item varies fastest, matching natural lexicographic order.
export function enumerateSettings(registry, component) {
  const settings = [{}];
  for (const name of component.items) {
    const { values } = registry.items[registry.itemIndex.get(name)];
    const grown = [];
    for (const prefix of settings) {
      for (const value of values) grown.push({ ...prefix, [name]: value });
    }
    settings.length = 0;
    settings.push(...grown);
  }
  return settings.map((setting) => Object.freeze(setting));
}

export function applySetting(registry, vector, setting) {
  const adjusted = [...vector];
  for (const [name, value] of Object.entries(setting)) {
    adjusted[registry.items[registry.itemIndex.get(name)].featureIndex] = value;
  }
  return adjusted;
}

function componentBatches(registry, component) {
  const querySet = new Set(component.queries);
  return [...registry.batches.values()].filter((batch) => querySet.has(batch.query));
}

// An item is charged at most once, but only when at least one record must be
// rewritten. Every rewritten record is retained as evidence.
export function settingChanges(registry, component, setting) {
  const changes = new Map(component.items.map((name) => [name, []]));
  for (const batch of componentBatches(registry, component)) {
    for (const [candidateId, vector] of Object.entries(batch.readings)) {
      for (const name of component.items) {
        const item = registry.items[registry.itemIndex.get(name)];
        const observed = vector[item.featureIndex];
        const wanted = setting[name];
        if (observed !== wanted) {
          changes.get(name).push({ batch: batch.id, query: batch.query, candidate: candidateId, from: observed, to: wanted });
        }
      }
    }
  }
  const charged = [];
  let cost = 0;
  for (const name of component.items) {
    const records = changes.get(name);
    if (records.length) {
      const item = registry.items[registry.itemIndex.get(name)];
      cost += item.cost;
      charged.push({ item, records });
    }
  }
  return { cost, charged, changes };
}
