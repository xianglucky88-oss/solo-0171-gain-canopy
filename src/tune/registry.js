import { featureSchema } from '../data/features.js';

// A tuning registry validates the caller's registration once and exposes the
// shared vocabulary every station and the aggregator reason against:
// reading batches, queries, target candidates, cutoff, the registered tunable
// item order (with finite legal values and a non-negative per-change cost)
// and the connected groups of queries that actually share tunable items.

function assertItem(input) {
  if (input === null || typeof input !== 'object') throw new RangeError('Tunable item must be an object');
  const { item, feature, values, cost } = input;
  if (typeof item !== 'string' || !item) throw new RangeError('Tunable item id must be a non-empty string');
  if (typeof feature !== 'string' || !feature) throw new RangeError('Tunable item feature must be a non-empty string');
  if (!Array.isArray(values) || !values.length) throw new RangeError('Tunable item needs at least one legal value');
  if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
    throw new RangeError('Legal values must be finite numbers');
  }
  if (new Set(values.map((value) => Number(value))).size !== values.length) {
    throw new RangeError('Legal values must be distinct');
  }
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
    throw new RangeError('Per-change cost must be a finite non-negative number');
  }
}

function assertQuery(input, itemIds) {
  if (input === null || typeof input !== 'object') throw new RangeError('Tuning query must be an object');
  const { id, target, cutoff, items } = input;
  if (typeof id !== 'string' || !id) throw new RangeError('Tuning query id must be a non-empty string');
  if (typeof target !== 'string' || !target) throw new RangeError('Target candidate id must be a non-empty string');
  if (!Number.isInteger(cutoff) || cutoff < 1 || cutoff > 512) throw new RangeError('Invalid tuning cutoff');
  if (!Array.isArray(items) || !items.length) throw new RangeError('Tuning query needs tunable items');
  const seen = new Set();
  for (const name of items) {
    if (typeof name !== 'string' || !itemIds.has(name)) throw new RangeError(`Unknown tunable item: ${name}`);
    if (seen.has(name)) throw new RangeError(`Duplicate tunable item on query ${id}`);
    seen.add(name);
  }
}

function assertBatch(input, queryIds) {
  if (input === null || typeof input !== 'object') throw new RangeError('Reading batch must be an object');
  const { id, query, readings } = input;
  if (typeof id !== 'string' || !id) throw new RangeError('Reading batch id must be a non-empty string');
  if (typeof query !== 'string' || !queryIds.has(query)) throw new RangeError(`Unknown query for batch ${id}`);
  if (readings === null || typeof readings !== 'object' || Array.isArray(readings)) {
    throw new RangeError(`Batch ${id} readings must be an object keyed by candidate id`);
  }
  if (!Object.keys(readings).length) throw new RangeError(`Batch ${id} has no readings`);
  for (const [candidateId, vector] of Object.entries(readings)) {
    if (!Array.isArray(vector) || !vector.length) throw new RangeError(`Reading for ${candidateId} must be a feature vector`);
    if (vector.some((value) => value !== null && (typeof value !== 'number' || !Number.isFinite(value)))) {
      throw new RangeError(`Reading for ${candidateId} must contain null or finite numbers`);
    }
  }
}

// Connected components over queries: two queries are linked when they share a
// tunable item. Each component must agree on one shared setting; components
// with disjoint items can be optimized and published independently.
function buildComponents(queries, itemOrder) {
  const parent = new Map(queries.map((query) => [query.id, query.id]));
  const find = (node) => {
    let root = node;
    while (parent.get(root) !== root) root = parent.get(root);
    let cursor = node;
    while (parent.get(cursor) !== root) {
      const next = parent.get(cursor);
      parent.set(cursor, root);
      cursor = next;
    }
    return root;
  };
  const union = (a, b) => parent.set(find(a), find(b));
  const owners = new Map();
  for (const query of queries) {
    for (const name of query.items) {
      if (owners.has(name)) union(query.id, owners.get(name));
      else owners.set(name, query.id);
    }
  }
  const grouped = new Map();
  for (const query of queries) {
    const root = find(query.id);
    if (!grouped.has(root)) grouped.set(root, []);
    grouped.get(root).push(query.id);
  }
  const byId = new Map();
  const components = [];
  for (const queryIdsOfComponent of grouped.values()) {
    const ordered = queryIdsOfComponent;
    const itemSet = new Set();
    for (const queryId of ordered) {
      const query = queries.find((entry) => entry.id === queryId);
      for (const name of query.items) itemSet.add(name);
    }
    const componentItems = itemOrder.filter(({ item }) => itemSet.has(item));
    const component = Object.freeze({
      id: `component:${ordered[0]}`,
      queries: Object.freeze([...ordered]),
      items: Object.freeze(componentItems.map(({ item }) => item)),
    });
    components.push(component);
    for (const queryId of ordered) byId.set(queryId, component);
  }
  return { components: Object.freeze(components), byId };
}

export function createRegistry(model, registration) {
  if (model === null || typeof model !== 'object' || !Array.isArray(model.schema) || !Array.isArray(model.trees)) {
    throw new RangeError('A trained ranking model is required');
  }
  if (registration === null || typeof registration !== 'object') throw new RangeError('Registration must be an object');
  const { station, items, queries, batches } = registration;
  if (typeof station !== 'string' || !station) throw new RangeError('Station id must be a non-empty string');

  const schema = featureSchema(model.schema);
  if (!Array.isArray(items) || !items.length) throw new RangeError('At least one tunable item is required');
  const itemIds = new Set();
  const itemOrder = [];
  for (const entry of items) {
    assertItem(entry);
    if (itemIds.has(entry.item)) throw new RangeError(`Duplicate tunable item: ${entry.item}`);
    if (!schema.includes(entry.feature)) throw new RangeError(`Unknown feature: ${entry.feature}`);
    itemIds.add(entry.item);
    itemOrder.push({
      item: entry.item,
      feature: entry.feature,
      featureIndex: schema.indexOf(entry.feature),
      values: Object.freeze([...entry.values]),
      cost: entry.cost,
    });
  }

  if (!Array.isArray(queries) || !queries.length) throw new RangeError('At least one tuning query is required');
  const queryIds = new Set();
  for (const entry of queries) {
    assertQuery(entry, itemIds);
    if (queryIds.has(entry.id)) throw new RangeError(`Duplicate tuning query: ${entry.id}`);
    queryIds.add(entry.id);
  }
  const queryMap = new Map();
  for (const entry of queries) {
    queryMap.set(entry.id, Object.freeze({ id: entry.id, target: entry.target, cutoff: entry.cutoff, items: Object.freeze([...entry.items]) }));
  }

  if (!Array.isArray(batches) || !batches.length) throw new RangeError('At least one baseline reading batch is required');
  const batchIds = new Set();
  const batchMap = new Map();
  for (const entry of batches) {
    assertBatch(entry, queryIds);
    if (batchIds.has(entry.id)) throw new RangeError(`Duplicate reading batch: ${entry.id}`);
    batchIds.add(entry.id);
    const width = schema.length;
    for (const [candidateId, vector] of Object.entries(entry.readings)) {
      if (vector.length !== width) throw new RangeError(`Reading for ${candidateId} does not match model schema width`);
    }
    batchMap.set(entry.id, Object.freeze({
      id: entry.id,
      query: entry.query,
      readings: Object.freeze(Object.fromEntries(Object.entries(entry.readings).map(([key, value]) => [key, Object.freeze([...value])]))),
    }));
  }

  const { components, byId } = buildComponents(queries, itemOrder);
  const frozenItems = Object.freeze(itemOrder.map((entry) => Object.freeze({ ...entry, values: entry.values })));
  return Object.freeze({
    model: Object.freeze(model),
    station,
    schema,
    width: schema.length,
    items: frozenItems,
    itemIndex: Object.freeze(new Map(frozenItems.map((entry, index) => [entry.item, index]))),
    queries: Object.freeze(queryMap),
    batches: Object.freeze(batchMap),
    components,
    componentOf: byId,
  });
}
