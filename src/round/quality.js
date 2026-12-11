import { relevanceGain } from '../objective/gain.js';
import { idealDcg } from '../objective/dcg.js';
import { maxWeightMatchingAnyCardinality } from './flow.js';

/**
 * End-of-round compliance review against the project's existing relevance
 * gain (2^grade - 1) and position discount (1/log2(position+2)).
 *
 * The round denominator is the maximum achievable discounted relevance
 * gain over the REGISTERED candidates and depths under the whole-round
 * unique-content constraint. Receipt locks and the actual displayed
 * arrangement are deliberately NOT imposed on this ideal. When the
 * denominator is zero the metric keeps the project's "no valid metric"
 * semantics: value is null (never treated as a measured zero).
 */
export function evaluateRoundQuality(round, plan) {
  const base = {
    metric: 'round_unique_ndcg',
    value: null,
    numerator: null,
    denominator: null,
    reason: null,
    byQuery: [],
  };

  if (!round.hasGrades) {
    return {
      ...base,
      reason: 'missing_relevance_labels',
      byQuery: round.queries.map((query) => ({
        queryId: query.id,
        actualGain: 0,
        idealGain: null,
      })),
    };
  }

  // Ideal round gain: full registration, uniqueness only, no locks.
  const edges = [];
  for (const slot of round.slots) {
    const query = round.queries[slot.queryIndex];
    for (const candidate of query.candidates) {
      edges.push({
        si: slot.index,
        ci: round.contentIndex.get(candidate.contentId),
        weight: relevanceGain(candidate.grade) * slot.discount,
      });
    }
  }
  const ideal = maxWeightMatchingAnyCardinality(round.slots.length, round.contents.length, edges);
  const denominator = ideal.weight;

  // Actual compliant board (the finalized arrangement, locks included).
  let numerator = 0;
  const gainByQuery = new Map(round.queries.map((query) => [query.id, 0]));
  for (const slot of plan.slots) {
    if (slot.state !== 'filled' || !slot.assignment) continue;
    const gain = relevanceGain(slot.assignment.grade) * slot.discount;
    numerator += gain;
    gainByQuery.set(slot.queryId, gainByQuery.get(slot.queryId) + gain);
  }

  const byQuery = round.queries.map((query) => ({
    queryId: query.id,
    actualGain: gainByQuery.get(query.id),
    idealGain: idealDcg(
      query.candidates.map((candidate) => candidate.grade),
      query.depth,
    ),
  }));

  if (!(denominator > 0)) {
    return { ...base, numerator, denominator: 0, reason: 'zero_denominator', byQuery };
  }

  return {
    ...base,
    value: numerator / denominator,
    numerator,
    denominator,
    reason: null,
    byQuery,
  };
}
