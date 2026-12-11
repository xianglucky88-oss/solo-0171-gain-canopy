// Bipartite matching primitives for the joint round scheduler.
//
// Left side : display positions (slots)
// Right side: cross-query content identities (capacity one per round)
// Edges     : a query's registered candidates; edge weight is the candidate
//             score (or relevance gain) multiplied by the slot discount.

/** Maximum cardinality of a slot->content matching (Kuhn DFS). */
export function maxMatchingCount(slotCount, contentCount, edges) {
  const adjacency = Array.from({ length: slotCount }, () => []);
  const seenPairs = new Set();
  for (const edge of edges) {
    const pairKey = edge.si * contentCount + edge.ci;
    if (!seenPairs.has(pairKey)) {
      seenPairs.add(pairKey);
      adjacency[edge.si].push(edge.ci);
    }
  }

  const matchedSlotOfContent = Array(contentCount).fill(-1);

  function augment(slot, visited) {
    for (const content of adjacency[slot]) {
      if (visited[content]) continue;
      visited[content] = true;
      const current = matchedSlotOfContent[content];
      if (current === -1 || augment(current, visited)) {
        matchedSlotOfContent[content] = slot;
        return true;
      }
    }
    return false;
  }

  let count = 0;
  for (let slot = 0; slot < slotCount; slot += 1) {
    if (augment(slot, Array(contentCount).fill(false))) count += 1;
  }
  return count;
}

function buildNetwork(slotCount, contentCount, edges) {
  const source = slotCount + contentCount;
  const sink = source + 1;
  const graph = Array.from({ length: sink + 1 }, () => []);

  const addEdge = (from, to, capacity, cost) => {
    const forward = { to, rev: graph[to].length, cap: capacity, cost };
    const backward = { to: from, rev: graph[from].length, cap: 0, cost: -cost };
    graph[from].push(forward);
    graph[to].push(backward);
    return forward;
  };

  for (let slot = 0; slot < slotCount; slot += 1) addEdge(source, slot, 1, 0);
  for (const edge of edges) {
    edge.forward = addEdge(edge.si, slotCount + edge.ci, 1, -edge.weight);
  }
  for (let content = 0; content < contentCount; content += 1) {
    addEdge(slotCount + content, sink, 1, 0);
  }
  return { graph, source, sink };
}

/**
 * Initial potentials = shortest distances from the source in the original
 * residual network (which is a layered DAG). Bellman-Ford style sweeps are
 * used because slot->content costs may be negative (weights may be negative
 * model scores).
 */
function initialPotentials(graph, source) {
  const size = graph.length;
  const potential = Array(size).fill(0);
  const distance = Array(size).fill(Infinity);
  distance[source] = 0;
  for (let pass = 0; pass < size - 1; pass += 1) {
    let changed = false;
    for (let vertex = 0; vertex < size; vertex += 1) {
      if (!Number.isFinite(distance[vertex])) continue;
      for (const edge of graph[vertex]) {
        if (edge.cap <= 0) continue;
        const candidate = distance[vertex] + edge.cost;
        if (candidate < distance[edge.to]) {
          distance[edge.to] = candidate;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  for (let vertex = 0; vertex < size; vertex += 1) {
    if (Number.isFinite(distance[vertex])) potential[vertex] = distance[vertex];
  }
  return potential;
}

/**
 * One shortest augmenting path with Dijkstra on reduced costs
 * c'(u,v) = c(u,v) + h[u] - h[v] (non-negative with valid potentials).
 * Returns the path edges in source->sink order and the original-cost sum.
 */
function augmentOne(graph, source, sink, potential) {
  const size = graph.length;
  const reduced = Array(size).fill(Infinity);
  const previousVertex = Array(size).fill(-1);
  const previousEdge = Array(size).fill(-1);
  const settled = Array(size).fill(false);
  reduced[source] = 0;

  for (let iteration = 0; iteration < size; iteration += 1) {
    let vertex = -1;
    let best = Infinity;
    for (let candidate = 0; candidate < size; candidate += 1) {
      if (!settled[candidate] && reduced[candidate] < best) {
        best = reduced[candidate];
        vertex = candidate;
      }
    }
    if (vertex === -1) break;
    settled[vertex] = true;

    for (let edgeIndex = 0; edgeIndex < graph[vertex].length; edgeIndex += 1) {
      const edge = graph[vertex][edgeIndex];
      if (edge.cap <= 0 || settled[edge.to]) continue;
      const reducedCost = edge.cost + potential[vertex] - potential[edge.to];
      const candidateDistance = reduced[vertex] + reducedCost;
      if (candidateDistance < reduced[edge.to]) {
        reduced[edge.to] = candidateDistance;
        previousVertex[edge.to] = vertex;
        previousEdge[edge.to] = edgeIndex;
      }
    }
  }

  if (!Number.isFinite(reduced[sink])) return null;

  // Update potentials with the reduced shortest distances.
  for (let vertex = 0; vertex < size; vertex += 1) {
    if (Number.isFinite(reduced[vertex])) potential[vertex] += reduced[vertex];
  }

  // Reconstruct the path (Dijkstra parents point to settled earlier nodes,
  // so the chain is acyclic) and apply the unit augmentation.
  const pathEdges = [];
  const chainGuard = size * 4;
  let steps = 0;
  let originalCost = 0;
  for (let vertex = sink; vertex !== source; ) {
    steps += 1;
    if (steps > chainGuard || previousVertex[vertex] === -1) {
      throw new Error('Round scheduler: could not reconstruct augmenting path');
    }
    const parent = previousVertex[vertex];
    const edge = graph[parent][previousEdge[vertex]];
    pathEdges.push(edge);
    originalCost += edge.cost;
    vertex = parent;
  }
  pathEdges.reverse();

  let added = Infinity;
  for (const edge of pathEdges) added = Math.min(added, edge.cap);
  for (const edge of pathEdges) {
    edge.cap -= added;
    graph[edge.to][edge.rev].cap += added;
  }

  return { added, pathCost: originalCost * added };
}

function matchedPairs(edges) {
  return edges.filter((edge) => edge.forward && edge.forward.cap === 0);
}

/**
 * Among matchings that saturate the maximum possible number of slots,
 * return the one with the largest total edge weight.
 */
export function weightedExactMatching(slotCount, contentCount, edges) {
  const maximumCount = maxMatchingCount(slotCount, contentCount, edges);
  if (maximumCount === 0 || edges.length === 0) {
    return { count: 0, weight: 0, pairs: [] };
  }

  const { graph, source, sink } = buildNetwork(slotCount, contentCount, edges);
  const potential = initialPotentials(graph, source);

  let sent = 0;
  while (sent < maximumCount) {
    const result = augmentOne(graph, source, sink, potential);
    if (!result) break;
    sent += result.added;
  }

  const pairs = matchedPairs(edges);
  const weight = pairs.reduce((sum, edge) => sum + edge.weight, 0);
  return { count: pairs.length, weight, pairs };
}

/**
 * Maximum total weight over matchings of ANY cardinality. Used for the
 * round relevance denominator: relevance gains are non-negative, but forcing
 * maximum cardinality can still trade a heavy placement for two lighter ones.
 * The successive-shortest-path cost curve is inspected at every flow level.
 */
export function maxWeightMatchingAnyCardinality(slotCount, contentCount, edges) {
  if (edges.length === 0 || slotCount === 0 || contentCount === 0) {
    return { weight: 0, pairs: [] };
  }

  const { graph, source, sink } = buildNetwork(slotCount, contentCount, edges);
  const potential = initialPotentials(graph, source);

  let totalCost = 0;
  let bestWeight = 0;
  let bestPairs = [];

  for (;;) {
    const result = augmentOne(graph, source, sink, potential);
    if (!result) break;
    totalCost += result.pathCost;
    const currentWeight = -totalCost;
    if (currentWeight > bestWeight) {
      bestWeight = currentWeight;
      bestPairs = matchedPairs(edges);
    }
  }

  return { weight: bestWeight, pairs: bestPairs };
}
