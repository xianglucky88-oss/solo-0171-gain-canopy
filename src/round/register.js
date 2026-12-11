import { discount } from '../objective/discount.js';

function firstDefined(object, keys) {
  for (const key of keys) {
    const value = object[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/**
 * Normalize and validate the registration of one display round.
 *
 * Canonical input shape:
 * {
 *   roundId?: string,
 *   queries: [
 *     {
 *       id: 'q1',
 *       depth: 2,                       // board depth (positions 0..depth-1)
 *       candidates: [
 *         { candidateId?, contentId: 'C1', score: 0.9, grade?: 3 }
 *       ]
 *     }
 *   ]
 * }
 *
 * `contentId` is the cross-query comparable content identity. It must be
 * unique inside one query's candidate list; the same content may appear in
 * several queries and is then constrained to at most one whole-round show.
 */
export function normalizeRound(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RangeError('Round registration must be an object');
  }

  const rawQueries = firstDefined(input, ['queries', 'queryGroups', 'groups']);
  if (!Array.isArray(rawQueries) || rawQueries.length === 0 || rawQueries.length > 128) {
    throw new RangeError('Round requires 1..128 registered queries');
  }

  const queryIds = new Set();
  let gradedCount = 0;
  let candidateCount = 0;

  const queries = rawQueries.map((rawQuery, queryIndex) => {
    if (!rawQuery || typeof rawQuery !== 'object' || Array.isArray(rawQuery)) {
      throw new RangeError(`Query #${queryIndex} must be an object`);
    }

    const id = firstDefined(rawQuery, ['id', 'queryId', 'query_id', 'qid', 'query']);
    if (typeof id !== 'string' || id.length === 0) {
      throw new RangeError(`Query #${queryIndex} requires a nonempty string id`);
    }
    if (queryIds.has(id)) throw new RangeError(`Duplicate query id: ${id}`);
    queryIds.add(id);

    const depth = firstDefined(rawQuery, ['depth', 'cutoff', 'limit', 'topK', 'top_k', 'size']);
    if (!Number.isInteger(depth) || depth < 1 || depth > 512) {
      throw new RangeError(`Query ${id}: depth must be an integer in [1, 512]`);
    }

    const rawCandidates = firstDefined(rawQuery, ['candidates', 'items', 'list', 'docs']);
    if (!Array.isArray(rawCandidates) || rawCandidates.length === 0 || rawCandidates.length > 512) {
      throw new RangeError(`Query ${id}: requires 1..512 registered candidates`);
    }

    const contentSeen = new Set();
    const candidates = rawCandidates.map((rawCandidate, candidateIndex) => {
      if (!rawCandidate || typeof rawCandidate !== 'object' || Array.isArray(rawCandidate)) {
        throw new RangeError(`Query ${id} candidate #${candidateIndex} must be an object`);
      }

      const contentId = firstDefined(rawCandidate, [
        'contentId', 'content_id', 'contentKey', 'content', 'itemId', 'item_id', 'key', 'id',
      ]);
      if (typeof contentId !== 'string' || contentId.length === 0) {
        throw new RangeError(`Query ${id} candidate #${candidateIndex} requires a content identity`);
      }
      if (contentSeen.has(contentId)) {
        throw new RangeError(`Query ${id}: content ${contentId} appears twice in the candidate order`);
      }
      contentSeen.add(contentId);

      const score = firstDefined(rawCandidate, ['score', 'modelScore', 'model_score', 'modelWeight', 'weight']);
      if (typeof score !== 'number' || !Number.isFinite(score)) {
        throw new RangeError(`Query ${id} content ${contentId}: score must be a finite number`);
      }

      let grade;
      const rawGrade = firstDefined(rawCandidate, ['grade', 'relevance', 'rel', 'label', 'rating']);
      if (rawGrade !== undefined) {
        if (!Number.isInteger(rawGrade) || rawGrade < 0 || rawGrade > 16) {
          throw new RangeError(`Query ${id} content ${contentId}: grade must be an integer in [0, 16]`);
        }
        grade = rawGrade;
        gradedCount += 1;
      }

      const candidateId = firstDefined(rawCandidate, ['candidateId', 'candidate_id', 'localId'])
        ?? `${id}:${candidateIndex}`;

      candidateCount += 1;
      return Object.freeze({
        candidateId: String(candidateId),
        contentId,
        candidateIndex,
        score,
        grade,
      });
    });

    return Object.freeze({ id, queryIndex, depth, candidates: Object.freeze(candidates) });
  });

  if (gradedCount > 0 && gradedCount !== candidateCount) {
    throw new RangeError('Relevance grades must be present on every candidate or on none');
  }
  const hasGrades = gradedCount === candidateCount;

  // Canonical slot order: query registration order, then board position.
  const slots = [];
  for (const query of queries) {
    for (let position = 0; position < query.depth; position += 1) {
      slots.push(Object.freeze({
        index: slots.length,
        queryIndex: query.queryIndex,
        queryId: query.id,
        position,
        depth: query.depth,
        discount: discount(position, query.depth),
        key: `${query.id}#${position}`,
      }));
    }
  }

  // Canonical content order: first encounter while walking queries/candidates.
  const contentMap = new Map();
  const contents = [];
  for (const query of queries) {
    for (const candidate of query.candidates) {
      if (!contentMap.has(candidate.contentId)) {
        const entry = Object.freeze({ contentId: candidate.contentId });
        contentMap.set(candidate.contentId, contents.length);
        contents.push(entry);
      }
    }
  }

  const queryById = new Map(queries.map((query) => [query.id, query]));
  const slotByQueryPosition = new Map();
  const contentByQuery = new Map();
  for (const slot of slots) {
    slotByQueryPosition.set(`${slot.queryIndex}:${slot.position}`, slot.index);
  }
  for (const query of queries) {
    contentByQuery.set(query.id, new Set(query.candidates.map((candidate) => candidate.contentId)));
  }

  return Object.freeze({
    roundId: typeof input.roundId === 'string' && input.roundId ? input.roundId : null,
    queries: Object.freeze(queries),
    slots: Object.freeze(slots),
    contents: Object.freeze(contents),
    contentIndex: contentMap,
    hasGrades,
    index: Object.freeze({ queryById, slotByQueryPosition, contentByQuery }),
  });
}

export function normalizeReceipt(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: { code: 'invalid_receipt', message: 'Receipt must be a JSON object' } };
  }
  const queryId = firstDefined(raw, ['queryId', 'query_id', 'query', 'qid']);
  const position = firstDefined(raw, ['position', 'pos', 'rank', 'index']);
  const contentId = firstDefined(raw, ['contentId', 'content_id', 'content', 'contentKey', 'itemId', 'item_id', 'key']);
  const receiptId = firstDefined(raw, ['receiptId', 'receipt_id', 'rid']);

  if (typeof queryId !== 'string' || !queryId) {
    return { error: { code: 'invalid_receipt', message: 'Receipt requires a nonempty queryId' } };
  }
  if (typeof contentId !== 'string' || !contentId) {
    return { error: { code: 'invalid_receipt', message: `Receipt for query ${queryId} requires a contentId` } };
  }
  if (!Number.isInteger(position)) {
    return {
      error: { code: 'invalid_position', message: `Receipt ${queryId}: position must be an integer (zero-based)` },
      queryId,
      position: raw.position,
      contentId,
    };
  }

  return {
    receipt: Object.freeze({
      queryId,
      position,
      contentId,
      receiptId: typeof receiptId === 'string' ? receiptId : null,
      key: `${queryId}\u0000${position}\u0000${contentId}`,
    }),
  };
}
