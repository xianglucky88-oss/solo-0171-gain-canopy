// 分布式双模型上线评审 —— 特征回单协议层
//
// 口径约束（与 src 既有实现保持一致）：
// 1. 两棵已训练排序树使用同一 schema（特征名顺序一致）、同一榜深 cutoff；
// 2. 站方持有互不重叠的特征列，回单只携带“分裂路由判定”（left/right）或
//    “该特征确认为空”，绝不携带原始特征数值，因此汇总端无法还原原始特征行；
// 3. 汇总端拿到判定后沿模型自身保存的结构路由到叶节点，逐树累加
//    rate * leaf.value，算术顺序与 src/boost/score.js 的 ensembleScore 完全相同；
// 4. 空值的走向由模型分裂节点上保存的 missingLeft 决定（src/tree/route.js），
//    站方只负责确认“缺失”这一事实。

import { ensembleScore } from '../boost/score.js';

export const MODEL_TAGS = Object.freeze(['new', 'old']);

/** 候选全局键：queryId + candidateId 在整批内唯一。 */
export function candidateKey(ref) {
  return JSON.stringify([ref.queryId, ref.candidateId]);
}

export function parseCandidateKey(key) {
  const [queryId, candidateId] = JSON.parse(key);
  return { queryId, candidateId };
}

export function keyOf(queryId, candidateId) {
  return candidateKey({ queryId, candidateId });
}

export function expandCompletion(completion) {
  // completion: Map 或普通对象，键为 candidateKey，值为 0/1。
  const out = {};
  const entries = completion instanceof Map ? completion.entries() : Object.entries(completion);
  for (const [key, label] of entries) {
    const { queryId, candidateId } = parseCandidateKey(key);
    if (!out[queryId]) out[queryId] = {};
    out[queryId][candidateId] = label;
  }
  return out;
}

export class ReviewProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ReviewProtocolError';
    this.code = code;
  }
}

/** 校验两套模型与评审请求的基础结构，返回标准化后的请求。 */
export function validateReviewRequest(input) {
  if (!input || typeof input !== 'object') throw new ReviewProtocolError('BAD_REQUEST', 'Review request must be an object');
  const { requestId, models, cutoff, threshold, queries, stations, countRequests, groups, receipts } = input;

  if (typeof requestId !== 'string' || !requestId) {
    throw new ReviewProtocolError('BAD_REQUEST', 'requestId must be a non-empty string');
  }
  if (!models || !models.new || !models.old) {
    throw new ReviewProtocolError('BAD_MODELS', 'request.models must contain trained { new, old } trees');
  }
  for (const tag of MODEL_TAGS) {
    const model = models[tag];
    if (!Array.isArray(model.schema) || !model.schema.length || !Array.isArray(model.trees) || !model.trees.length) {
      throw new ReviewProtocolError('BAD_MODEL', `models.${tag} must be a trained ranking model`);
    }
    if (typeof model.rate !== 'number' || !(model.rate > 0)) {
      throw new ReviewProtocolError('BAD_MODEL', `models.${tag}.rate must be a positive number`);
    }
  }
  const [newSchema, oldSchema] = [models.new.schema, models.old.schema];
  if (newSchema.length !== oldSchema.length || newSchema.some((name, i) => name !== oldSchema[i])) {
    throw new RangeError('Ranking schemas are incompatible');
  }
  if (!Number.isInteger(cutoff) || cutoff < 1 || cutoff > 512) {
    throw new RangeError('Invalid metric cutoff');
  }
  if (threshold !== undefined && threshold !== null && (typeof threshold !== 'number' || !Number.isFinite(threshold))) {
    throw new ReviewProtocolError('BAD_THRESHOLD', 'threshold must be a finite number or omitted');
  }
  if (!Array.isArray(queries) || !queries.length) {
    throw new ReviewProtocolError('BAD_QUERIES', 'queries must be a non-empty array');
  }

  const queryIds = new Set();
  const queryIndex = new Map();
  queries.forEach((query, qi) => {
    if (typeof query.id !== 'string' || !query.id) {
      throw new ReviewProtocolError('BAD_QUERY', `queries[${qi}].id must be a non-empty string`);
    }
    if (queryIds.has(query.id)) throw new RangeError(`Duplicate query: ${query.id}`);
    queryIds.add(query.id);
    queryIndex.set(query.id, qi);
    if (!Array.isArray(query.items) || !query.items.length || query.items.length > 512) {
      throw new ReviewProtocolError('BAD_QUERY', `Query ${query.id} must have 1..512 candidates`);
    }
    const candidateIds = new Set();
    query.items.forEach((item, ci) => {
      if (typeof item.id !== 'string' || !item.id) {
        throw new ReviewProtocolError('BAD_CANDIDATE', `queries[${qi}].items[${ci}].id must be a non-empty string`);
      }
      if (candidateIds.has(item.id)) throw new RangeError(`Candidate identifiers must be unique within a query: ${query.id}/${item.id}`);
      candidateIds.add(item.id);
      if (item.label !== undefined && item.label !== null && (item.label !== 0 && item.label !== 1)) {
        throw new ReviewProtocolError('BAD_LABEL', `Review labels are binary 0/1: ${query.id}/${item.id}`);
      }
    });
  });

  const stationOwners = validateStations(stations, newSchema);

  const countRequestIds = new Set();
  if (countRequests !== undefined) {
    if (!Array.isArray(countRequests)) throw new ReviewProtocolError('BAD_COUNT_PLAN', 'countRequests must be an array');
    for (const slot of countRequests) {
      if (typeof slot.id !== 'string' || !slot.id || countRequestIds.has(slot.id)) {
        throw new ReviewProtocolError('BAD_COUNT_PLAN', 'countRequest.id must be unique non-empty string');
      }
      countRequestIds.add(slot.id);
      if (typeof slot.source !== 'string' || !slot.source) {
        throw new ReviewProtocolError('BAD_COUNT_PLAN', `countRequest ${slot.id}.source must be a station id`);
      }
      assertCoverage(slot.coverage, queries, `countRequest ${slot.id}`);
    }
  }

  const groupIds = new Set();
  const groupedQuery = new Set();
  if (groups !== undefined) {
    if (!Array.isArray(groups)) throw new ReviewProtocolError('BAD_GROUPS', 'groups must be an array');
    for (const group of groups) {
      if (typeof group.id !== 'string' || !group.id || groupIds.has(group.id)) {
        throw new ReviewProtocolError('BAD_GROUP', 'group.id must be unique non-empty string');
      }
      groupIds.add(group.id);
      if (!Array.isArray(group.queryIds) || !group.queryIds.length) {
        throw new ReviewProtocolError('BAD_GROUP', `group ${group.id} needs queryIds`);
      }
      for (const qid of group.queryIds) {
        if (!queryIds.has(qid)) throw new ReviewProtocolError('BAD_GROUP', `group ${group.id} references unknown query ${qid}`);
        if (groupedQuery.has(qid)) throw new ReviewProtocolError('BAD_GROUP', `query ${qid} belongs to multiple declared groups`);
        groupedQuery.add(qid);
      }
    }
  }

  if (receipts !== undefined && !Array.isArray(receipts)) {
    throw new ReviewProtocolError('BAD_RECEIPTS', 'receipts must be an array');
  }

  return Object.freeze({
    requestId: input.requestId,
    models: input.models,
    schema: newSchema,
    cutoff,
    threshold: threshold === null ? undefined : threshold,
    queries,
    stations: stations ?? [],
    stationOwners,
    countRequests: countRequests ?? [],
    groups: groups ?? [],
    receipts: receipts ?? [],
    queryIds,
    queryIndex,
  });
}

function validateStations(stations, schema) {
  const owners = new Map(); // feature name -> station id
  if (stations === undefined) return owners;
  if (!Array.isArray(stations)) throw new ReviewProtocolError('BAD_STATIONS', 'stations must be an array');
  const stationIds = new Set();
  for (const station of stations) {
    if (!station || typeof station.id !== 'string' || !station.id || stationIds.has(station.id)) {
      throw new ReviewProtocolError('BAD_STATION', 'station.id must be unique non-empty string');
    }
    stationIds.add(station.id);
    if (!Array.isArray(station.features) || !station.features.length) {
      throw new ReviewProtocolError('BAD_STATION', `station ${station.id} must own at least one feature`);
    }
    for (const name of station.features) {
      if (typeof name !== 'string' || !schema.includes(name)) {
        throw new ReviewProtocolError('BAD_STATION_FEATURE', `station ${station.id} owns unknown schema feature: ${String(name)}`);
      }
      if (owners.has(name)) {
        throw new ReviewProtocolError('BAD_STATION_FEATURE', `feature ${name} is held by multiple stations`);
      }
      owners.set(name, station.id);
    }
  }
  return owners;
}

export function assertCoverage(coverage, queries, where) {
  if (!Array.isArray(coverage) || !coverage.length) {
    throw new ReviewProtocolError('BAD_COVERAGE', `${where}: coverage must be a non-empty array of candidate refs`);
  }
  const byQuery = new Map(queries.map((q) => [q.id, new Set(q.items.map((i) => i.id))]));
  const seen = new Set();
  for (const ref of coverage) {
    if (!ref || typeof ref.queryId !== 'string' || typeof ref.candidateId !== 'string') {
      throw new ReviewProtocolError('BAD_COVERAGE', `${where}: each coverage item needs queryId/candidateId`);
    }
    const candidates = byQuery.get(ref.queryId);
    if (!candidates || !candidates.has(ref.candidateId)) {
      throw new ReviewProtocolError('BAD_COVERAGE', `${where}: unknown candidate ${ref.queryId}/${ref.candidateId}`);
    }
    const key = candidateKey(ref);
    if (seen.has(key)) throw new ReviewProtocolError('BAD_COVERAGE', `${where}: duplicate coverage member ${key}`);
    seen.add(key);
  }
  return coverage.map((ref) => candidateKey(ref));
}

/** 索引一套模型的全部分裂节点，nodeKey 在模型/轮次/路径下稳定。 */
export function indexModelNodes(model, tag) {
  const nodes = [];
  model.trees.forEach((tree, round) => {
    const walk = (node, path) => {
      if (Object.hasOwn(node, 'value')) return;
      const pathKey = path === '' ? 'root' : path;
      const nodeKey = `${tag}:${round}:${pathKey}`;
      nodes.push({
        nodeKey,
        model: tag,
        round,
        path: pathKey,
        featureIndex: node.feature,
        feature: model.schema[node.feature],
        threshold: node.threshold,
        missingLeft: node.missingLeft,
      });
      walk(node.left, `${path}L`);
      walk(node.right, `${path}R`);
    };
    walk(tree, '');
  });
  return nodes;
}

export function buildModelPlan(models) {
  const newNodes = indexModelNodes(models.new, 'new');
  const oldNodes = indexModelNodes(models.old, 'old');
  const allNodes = [...newNodes, ...oldNodes];
  const nodeByKey = new Map(allNodes.map((n) => [n.nodeKey, n]));
  return { newNodes, oldNodes, allNodes, nodeByKey };
}

/**
 * 站方签发特征回单。
 *
 * @param {object} station `{ id, features: string[] }`，该站持有的特征列名
 * @param {object} request 经 validateReviewRequest 标准化的评审请求（或原始请求）
 * @param {Map<string,object>|object} rawTable 候选键 -> 该站持有列的原始值
 *        （`{ featureName: number | null }`）。原始表只存在于站方/模拟环境，
 *        不会进入回单。
 * @returns {Array<object>} 每个候选一张 `type:'feature'` 回单
 */
export function issueStationReceipts(station, request, rawTable) {
  const req = request.__validated ? request : validateReviewRequest(request);
  if (!station || typeof station.id !== 'string' || !Array.isArray(station.features) || !station.features.length) {
    throw new ReviewProtocolError('BAD_STATION', 'issueStationReceipts requires { id, features }');
  }
  const plan = buildModelPlan(req.models);
  const receipts = [];
  for (const query of req.queries) {
    for (const item of query.items) {
      const key = keyOf(query.id, item.id);
      const row = rawTable instanceof Map ? rawTable.get(key) : rawTable[key];
      if (!row || typeof row !== 'object') {
        throw new ReviewProtocolError('MISSING_STATION_DATA', `station ${station.id} has no raw row for ${key}`);
      }
      const features = {};
      for (const fname of station.features) {
        if (!req.schema.includes(fname)) {
          throw new ReviewProtocolError('BAD_STATION_FEATURE', `station ${station.id} cannot issue unknown feature ${fname}`);
        }
        if (!Object.hasOwn(row, fname)) {
          throw new ReviewProtocolError('MISSING_STATION_DATA', `station ${station.id} missing column ${fname} for ${key}`);
        }
        const value = row[fname];
        if (value === null) {
          // 确认缺失：汇总端将按各分裂节点保存的 missingLeft 路由。
          features[fname] = Object.freeze({ state: 'missing' });
          continue;
        }
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw new ReviewProtocolError('BAD_FEATURE_VALUE', `feature ${fname} of ${key} must be null or finite number`);
        }
        const verdicts = {};
        for (const node of plan.allNodes) {
          if (node.feature !== fname) continue;
          // 与 src/tree/route.js 的 goesLeft 完全同构（此处 value 已确认为非空）。
          verdicts[node.nodeKey] = value <= node.threshold ? 'left' : 'right';
        }
        features[fname] = Object.freeze({ state: 'routed', verdicts: Object.freeze(verdicts) });
      }
      receipts.push(Object.freeze({
        type: 'feature',
        receiptId: `feature:${station.id}:${query.id}:${item.id}`,
        source: station.id,
        queryId: query.id,
        candidateId: item.id,
        features: Object.freeze(features),
      }));
    }
  }
  return receipts;
}

/** 把一次站方批量交付（多张候选回单或 feature-batch）展开为原子回单数组。 */
export function expandReceipts(receiptOrList) {
  const list = Array.isArray(receiptOrList) ? receiptOrList : [receiptOrList];
  const out = [];
  for (const receipt of list) {
    if (!receipt || typeof receipt !== 'object') throw new ReviewProtocolError('BAD_RECEIPT', 'Receipt must be an object');
    if (receipt.type === 'feature-batch') {
      if (!Array.isArray(receipt.entries)) throw new ReviewProtocolError('BAD_RECEIPT', 'feature-batch needs entries');
      receipt.entries.forEach((entry, i) => {
        out.push({
          type: 'feature',
          receiptId: `${receipt.receiptId ?? 'feature-batch'}#${i}`,
          source: receipt.source,
          seq: receipt.seq,
          queryId: entry.queryId,
          candidateId: entry.candidateId,
          features: entry.features,
        });
      });
    } else {
      out.push(receipt);
    }
  }
  return out;
}

/**
 * 隐私审计：检查回单载荷是否含原始数值，并由判定位反推每个特征的可行区间。
 * 路由判定只给出 v <= t（左）或 v > t（右），交集为半开区间 (lo, hi]，
 * 对连续特征不可能被唯一还原；缺失仅暴露 null 事实（协议允许）。
 */
export function auditFeaturePrivacy(receipts, request) {
  const req = request.__validated ? request : validateReviewRequest(request);
  const plan = buildModelPlan(req.models);
  const nodeByKey = plan.nodeByKey;
  const findings = [];
  let rawValueFieldPresent = false;

  const scanForNumbers = (value, path) => {
    if (value === null) return;
    if (typeof value === 'number') {
      // 回单中允许的数字字段只有 count/label/seq/threshold? 特征回单不应有任何数字。
      rawValueFieldPresent = true;
      findings.push({ issue: 'numeric-field-in-feature-receipt', path });
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => scanForNumbers(v, `${path}[${i}]`));
    } else if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) scanForNumbers(v, `${path}.${k}`);
    }
  };

  for (const receipt of expandReceipts(receipts)) {
    if (receipt.type !== 'feature') continue;
    scanForNumbers(receipt.features, `receipt ${receipt.receiptId}.features`);
    for (const [fname, evidence] of Object.entries(receipt.features ?? {})) {
      const base = {
        receiptId: receipt.receiptId,
        source: receipt.source,
        queryId: receipt.queryId,
        candidateId: receipt.candidateId,
        feature: fname,
      };
      if (evidence.state === 'missing') {
        findings.push({ ...base, state: 'missing-confirmed', reconstructible: false });
        continue;
      }
      if (evidence.state !== 'routed' || typeof evidence.verdicts !== 'object') {
        findings.push({ ...base, state: 'malformed', reconstructible: true });
        continue;
      }
      const constraints = [];
      for (const [nodeKey, verdict] of Object.entries(evidence.verdicts)) {
        const node = nodeByKey.get(nodeKey);
        if (!node) {
          findings.push({ ...base, issue: 'unknown-node-key', nodeKey });
          continue;
        }
        if (verdict !== 'left' && verdict !== 'right') {
          findings.push({ ...base, issue: 'bad-verdict', nodeKey, verdict });
          continue;
        }
        constraints.push({ nodeKey, threshold: node.threshold, verdict });
      }
      const interval = feasibleInterval(constraints);
      findings.push({
        ...base,
        state: 'routed',
        verdictCount: constraints.length,
        feasibleInterval: interval,
        // 仅当上下界相等（矛盾约束）时才可能“钉死”，合法路径下不会发生。
        exactRecoveryPossible: Number.isFinite(interval.lowerExclusive)
          && Number.isFinite(interval.upperInclusive)
          && interval.lowerExclusive === interval.upperInclusive,
      });
    }
  }
  return {
    rawValueFieldPresent,
    featureRowsReconstructible: findings.some((f) => f.exactRecoveryPossible || f.state === 'malformed'),
    findings,
  };
}

export function feasibleInterval(constraints) {
  let lowerExclusive = -Infinity; // verdict 'right' => v > threshold
  let upperInclusive = Infinity;  // verdict 'left'  => v <= threshold
  for (const c of constraints) {
    if (c.verdict === 'left') upperInclusive = Math.min(upperInclusive, c.threshold);
    else lowerExclusive = Math.max(lowerExclusive, c.threshold);
  }
  return { lowerExclusive, upperInclusive, feasible: lowerExclusive < upperInclusive };
}

/**
 * 集中处理参照实现：用完整特征行直接求双模型分数（既有 ensembleScore 口径），
 * 供一致性核对与测试使用。返回按查询、按原始候选次序对齐的分数。
 */
export function centralDualScores(request, rawTable) {
  const req = request.__validated ? request : validateReviewRequest(request);
  const result = [];
  for (const query of req.queries) {
    const rows = query.items.map((item) => {
      const key = keyOf(query.id, item.id);
      const row = rawTable instanceof Map ? rawTable.get(key) : rawTable[key];
      if (!row) throw new ReviewProtocolError('MISSING_RAW_ROW', `central scoring lacks ${key}`);
      return req.schema.map((name) => (Object.hasOwn(row, name) ? row[name] : null));
    });
    const scoresNew = rows.map((features) => ensembleScore(req.models.new.trees, req.models.new.rate, features));
    const scoresOld = rows.map((features) => ensembleScore(req.models.old.trees, req.models.old.rate, features));
    result.push({ queryId: query.id, scoresNew, scoresOld });
  }
  return result;
}
