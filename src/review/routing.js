// 回单驱动的双模型路由与榜单。
// 汇总端不接触原始特征值：每个分裂节点的走向来自特征回单中的判定，
// 或在站方确认缺失时使用模型保存的 missingLeft。

import { rankedIndices } from '../objective/order.js';
import { candidateKey } from './protocol.js';

/**
 * 汇总端证据索引。
 * feature: Map<candidateKey, Map<featureName, evidence>>
 * labels:  Map<candidateKey, { label, source, receiptId }>
 * counts:  Array<normalized count constraint>
 */
export function createEvidence() {
  return { feature: new Map(), labels: new Map(), counts: [] };
}

/**
 * 计算一个候选在一个模型下的分数状态。
 * @returns {{ status:'determined', score:number } |
 *            { status:'pending', score:number|null, invariantScore:number|null,
 *              range:{min:number,max:number}, unresolved:Array }}
 */
export function routeCandidateModel(model, tag, queryId, candidateId, featureMap) {
  const featureEvidence = featureMap ?? null;
  const treeResults = model.trees.map((tree, round) => routeTree(tree, model.schema, model.rate, featureEvidence, tag, round));
  const unresolved = treeResults.flatMap((r) => r.unresolved);
  const perTree = treeResults.map((r) => r.contributions);

  // 每个树的可能贡献区间；ensemble 的保守可达区间为各树区间之和。
  let minTotal = 0;
  let maxTotal = 0;
  let allSingleton = true;
  let exactTotal = 0;
  for (const values of perTree) {
    const mn = Math.min(...values);
    const mx = Math.max(...values);
    minTotal += mn;
    maxTotal += mx;
    if (values.length !== 1) allSingleton = false;
    exactTotal += values[0]; // 全解析时每棵树只有一个叶贡献
  }

  if (unresolved.length === 0 && allSingleton) {
    return { status: 'determined', score: exactTotal, unresolved: [] };
  }
  // 存在未回传判定的节点；若所有可达叶贡献恰好相同，则该特征不影响结果。
  if (minTotal === maxTotal) {
    return { status: 'determined', score: minTotal, invariant: true, unresolved };
  }
  return {
    status: 'pending',
    score: null,
    invariantScore: null,
    range: { min: minTotal, max: maxTotal },
    unresolved: dedupeUnresolved(unresolved),
  };
}

function dedupeUnresolved(list) {
  const seen = new Set();
  const out = [];
  for (const u of list) {
    const k = u.nodeKey;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(u);
    }
  }
  return out;
}

/** 单树符号路由：返回可达叶贡献与阻塞节点。 */
function routeTree(tree, schema, rate, featureEvidence, tag, round) {
  const contributions = [];
  const unresolved = [];
  const walk = (node, path) => {
    if (Object.hasOwn(node, 'value')) {
      contributions.push(rate * node.value);
      return;
    }
    const nodeKey = `${tag}:${round}:${path === '' ? 'root' : path}`;
    const fname = schema[node.feature];
    const ev = featureEvidence?.get(fname);
    let goLeft = null;
    if (ev && ev.state === 'missing') {
      goLeft = node.missingLeft; // 确认缺失后沿用模型训练时保存的原有走向
    } else if (ev && ev.state === 'routed') {
      const verdict = ev.verdicts?.[nodeKey];
      if (verdict === 'left') goLeft = true;
      else if (verdict === 'right') goLeft = false;
    }
    if (goLeft === null) {
      unresolved.push({ model: tag, round, nodeKey, feature: fname, threshold: node.threshold });
      walk(node.left, `${path}L`);
      walk(node.right, `${path}R`);
      return;
    }
    walk(goLeft ? node.left : node.right, `${path}${goLeft ? 'L' : 'R'}`);
  };
  walk(tree, '');
  return { contributions, unresolved };
}

/**
 * 评价一个查询下全部候选的双模型路由与榜单。
 * 榜单顺序复用既有 rankedIndices：分数降序、同分按原始查询次序（稳定）。
 */
export function evaluateQueryRanking(request, evidence, query) {
  const qkey = query.id;
  const perCandidate = query.items.map((item) => {
    const key = candidateKey({ queryId: qkey, candidateId: item.id });
    const featureMap = evidence.feature.get(key) ?? new Map();
    const routedNew = routeCandidateModel(request.models.new, 'new', qkey, item.id, featureMap);
    const routedOld = routeCandidateModel(request.models.old, 'old', qkey, item.id, featureMap);
    return { item, key, routedNew, routedOld };
  });

  const unresolved = [];
  let determined = true;
  const scoresNew = [];
  const scoresOld = [];
  const candidateStates = [];

  perCandidate.forEach(({ item, routedNew, routedOld }, index) => {
    scoresNew.push(routedNew.status === 'determined' ? routedNew.score : null);
    scoresOld.push(routedOld.status === 'determined' ? routedOld.score : null);
    const candPending = [];
    if (routedNew.status === 'pending') {
      determined = false;
      candPending.push({ model: 'new', range: routedNew.range, unresolved: routedNew.unresolved });
      unresolved.push(...routedNew.unresolved.map((u) => ({ ...u, queryId: qkey, candidateId: item.id })));
    }
    if (routedOld.status === 'pending') {
      determined = false;
      candPending.push({ model: 'old', range: routedOld.range, unresolved: routedOld.unresolved });
      unresolved.push(...routedOld.unresolved.map((u) => ({ ...u, queryId: qkey, candidateId: item.id })));
    }
    candidateStates.push({
      queryId: qkey,
      candidateId: item.id,
      key: candidateKey({ queryId: qkey, candidateId: item.id }),
      new: routedNew.status === 'determined'
        ? { status: 'determined', score: routedNew.score, invariant: !!routedNew.invariant }
        : { status: 'pending', range: routedNew.range, unresolved: routedNew.unresolved },
      old: routedOld.status === 'determined'
        ? { status: 'determined', score: routedOld.score, invariant: !!routedOld.invariant }
        : { status: 'pending', range: routedOld.range, unresolved: routedOld.unresolved },
      pending: candPending.length > 0,
    });
  });

  const result = {
    queryId: qkey,
    determined,
    candidates: candidateStates,
    unresolved: dedupeUnresolved(unresolved),
    scores: { new: scoresNew, old: scoresOld },
    ranking: null,
    orderIds: null,
  };

  if (determined) {
    // 与 src/serve/rank.js 完全相同的稳定排序口径。
    const orderNewIndex = rankedIndices(scoresNew);
    const orderOldIndex = rankedIndices(scoresOld);
    const depth = request.cutoff; // 双榜共用同一榜深（同深度榜单）
    result.orderIds = {
      new: orderNewIndex.map((i) => query.items[i].id),
      old: orderOldIndex.map((i) => query.items[i].id),
    };
    result.ranking = {
      new: orderNewIndex.map((i) => ({ candidateId: query.items[i].id, score: scoresNew[i], originalIndex: i })),
      old: orderOldIndex.map((i) => ({ candidateId: query.items[i].id, score: scoresOld[i], originalIndex: i })),
    };
    result.topK = {
      new: result.ranking.new.slice(0, depth),
      old: result.ranking.old.slice(0, depth),
    };
  }
  return result;
}

/** 评价请求范围内全部查询的双榜。 */
export function evaluateAllRankings(request, evidence, scopeQueryIds = null) {
  const scope = scopeQueryIds ? new Set(scopeQueryIds) : null;
  const rankings = new Map();
  const statuses = [];
  for (const query of request.queries) {
    if (scope && !scope.has(query.id)) continue;
    const r = evaluateQueryRanking(request, evidence, query);
    rankings.set(query.id, r);
    statuses.push(r);
  }
  return {
    rankings,
    statuses,
    allDetermined: statuses.every((r) => r.determined),
    determinedQueryIds: statuses.filter((r) => r.determined).map((r) => r.queryId),
    pendingQueryIds: statuses.filter((r) => !r.determined).map((r) => r.queryId),
  };
}
