import { featureSchema } from '../data/features.js';
import { dataset } from '../data/dataset.js';
import { digest } from './canonical.js';

const MAX_STATIONS = 64;

function resolvePlacement(placement, items) {
  if (Number.isInteger(placement)) {
    if (placement < 1 || placement > MAX_STATIONS) throw new RangeError('Invalid station count');
    const stations = Array.from({ length: placement }, (_, index) => `S${index}`);
    return { stations, stationOf: (index) => stations[index % stations.length] };
  }
  if (Array.isArray(placement)) {
    if (!placement.length || placement.length > MAX_STATIONS || placement.some((id) => typeof id !== 'string' || !id) || new Set(placement).size !== placement.length) {
      throw new RangeError('Invalid station list');
    }
    const stations = [...placement];
    return { stations, stationOf: (index) => stations[index % stations.length] };
  }
  if (typeof placement === 'function') {
    const assigned = items.map((item) => placement(item.queryId, item.candidateId));
    if (assigned.some((id) => typeof id !== 'string' || !id)) throw new RangeError('Placement must name stations');
    const stations = [...new Set(assigned)].sort();
    return { stations, stationOf: (index) => assigned[index] };
  }
  throw new RangeError('Invalid placement');
}

// 把验证后的查询分组按布局分配到分站，输出归属清单。原始特征行只出现在分站状态中，
// 清单与摘要只含查询与候选标识，供协调端与复核方核对归属。
export function federatedDeployment(groups, schema, placement = 2) {
  const features = featureSchema(schema);
  const data = dataset(groups, features.length);
  const flat = [];
  data.forEach((query, queryIndex) => query.items.forEach((item, itemIndex) => flat.push({ query, queryIndex, item, itemIndex })));
  const layout = resolvePlacement(placement, flat.map(({ query, item }) => ({ queryId: query.id, candidateId: item.id })));
  const rows = new Map(layout.stations.map((id) => [id, []]));
  const assignments = Object.fromEntries(layout.stations.map((id) => [id, []]));
  const queries = data.map((query) => ({ id: query.id, holders: [] }));
  flat.forEach(({ query, queryIndex, item, itemIndex }, index) => {
    const stationId = layout.stationOf(index);
    const row = { queryIndex, itemIndex, queryId: query.id, id: item.id, features: item.features, grade: item.grade, score: 0, g: 0, h: 0 };
    rows.get(stationId).push(row);
    assignments[stationId].push([query.id, item.id]);
    queries[queryIndex].holders.push({ station: stationId, itemIndex, row });
  });
  const manifest = { stations: layout.stations, assignments };
  return {
    schema: features,
    groups: data,
    queries,
    stations: layout.stations.map((id) => ({ id, rows: rows.get(id) })),
    manifest,
    manifestDigest: digest(manifest),
  };
}
