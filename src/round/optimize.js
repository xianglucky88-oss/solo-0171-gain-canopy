import { weightedExactMatching } from './flow.js';
import { findVacancyWitness } from './witness.js';

const TIE_EPSILON = 1e-9;

function sameOptimalValue(left, right) {
  const scale = Math.max(1, Math.abs(left), Math.abs(right));
  return Math.abs(left - right) <= TIE_EPSILON * scale;
}

/**
 * Build the residual problem after receipt locks:
 * - locked slots leave the open position set;
 * - contents already shown by accepted receipts are consumed globally and
 *   removed from the usable content set;
 * - every remaining slot keeps all of its query's registered candidates
 *   whose content is still free.
 */
export function buildResidual(round, lockBySlot) {
  const slotDefs = [];
  for (const slot of round.slots) {
    if (!lockBySlot.has(slot.index)) {
      slotDefs.push({ ...slot });
    }
  }

  const lockedContents = new Set(lockBySlot.values());
  const contentDefs = round.contents
    .filter((content) => !lockedContents.has(content.contentId))
    .map((content) => ({ ...content }));

  const contentIndexOf = new Map(contentDefs.map((content, index) => [content.contentId, index]));
  const localSlotIndexOf = new Map(slotDefs.map((slot, index) => [slot.index, index]));

  const edges = [];
  for (const slot of slotDefs) {
    const query = round.queries[slot.queryIndex];
    const slotIndex = localSlotIndexOf.get(slot.index);
    for (const candidate of query.candidates) {
      const contentIndex = contentIndexOf.get(candidate.contentId);
      if (contentIndex === undefined) continue;
      edges.push({
        si: slotIndex,
        ci: contentIndex,
        globalSlotIndex: slot.index,
        contentId: candidate.contentId,
        candidateId: candidate.candidateId,
        candidateIndex: candidate.candidateIndex,
        score: candidate.score,
        grade: candidate.grade,
        weight: candidate.score * slot.discount,
      });
    }
  }

  return { slotDefs, contentDefs, edges };
}

/**
 * Solve a sub-problem over the slots strictly after `fromLocal` with the
 * given extra consumed content and already-used contents removed.
 */
function solveLaterSlots(residual, fromLocal, usedContentIndices, extraRemovedContent) {
  const laterSlots = residual.slotDefs.slice(fromLocal + 1);
  const used = new Set(usedContentIndices);
  if (extraRemovedContent !== null && extraRemovedContent !== undefined) used.add(extraRemovedContent);

  const edges = [];
  for (const edge of residual.edges) {
    if (edge.si <= fromLocal) continue;
    if (used.has(edge.ci)) continue;
    edges.push({ ...edge, si: edge.si - (fromLocal + 1) });
  }

  return weightedExactMatching(laterSlots.length, residual.contentDefs.length, edges);
}

/**
 * Cardinality-first, weighted-score-second optimum with the prescribed
 * deterministic tie-break:
 *
 * Walk open slots in canonical order (query order, then position). For each
 * slot try its candidate options in the query's original candidate order,
 * then the empty option last ("空位排在候选之后"). Pick the first option
 * that can still be extended to a globally optimal (maximum-fill,
 * maximum-weight) arrangement. The resulting choice map is the unique
 * lexicographically first optimal arrangement.
 */
export function solveCanonical(residual) {
  const { slotDefs, contentDefs, edges } = residual;
  const slotCount = slotDefs.length;
  if (slotCount === 0) {
    return { count: 0, weight: 0, choices: new Map() };
  }

  const base = weightedExactMatching(slotCount, contentDefs.length, edges);
  const optimalCount = base.count;
  const optimalWeight = base.weight;

  const choices = new Map();
  const usedContentIndices = new Set();
  let committedCount = 0;
  let committedWeight = 0;

  for (let localSlot = 0; localSlot < slotCount; localSlot += 1) {
    const options = edges
      .filter((edge) => edge.si === localSlot && !usedContentIndices.has(edge.ci))
      .sort((left, right) => left.candidateIndex - right.candidateIndex);

    let pickedEdge = null;

    for (const option of options) {
      const completion = solveLaterSlots(residual, localSlot, usedContentIndices, option.ci);
      const requiredCount = optimalCount - committedCount - 1;
      const projectedWeight = committedWeight + option.weight + completion.weight;
      if (completion.count === requiredCount && sameOptimalValue(projectedWeight, optimalWeight)) {
        pickedEdge = option;
        break;
      }
    }

    if (!pickedEdge) {
      // Empty slot is the last-preference option.
      const completion = solveLaterSlots(residual, localSlot, usedContentIndices, null);
      const requiredCount = optimalCount - committedCount;
      const projectedWeight = committedWeight + completion.weight;
      if (completion.count === requiredCount && sameOptimalValue(projectedWeight, optimalWeight)) {
        choices.set(localSlot, null);
        continue;
      }
      throw new Error('Round scheduler: canonical tie-break could not extend the optimum');
    }

    choices.set(localSlot, pickedEdge);
    committedCount += 1;
    committedWeight += pickedEdge.weight;
    usedContentIndices.add(pickedEdge.ci);
  }

  return { count: optimalCount, weight: committedWeight, choices };
}

function slotEntry(slot, candidate, { locked, receipt }) {
  if (!candidate) {
    return {
      key: slot.key,
      queryId: slot.queryId,
      queryIndex: slot.queryIndex,
      position: slot.position,
      depth: slot.depth,
      discount: slot.discount,
      state: 'empty',
      locked,
      receipt: receipt ?? null,
      assignment: null,
    };
  }
  return {
    key: slot.key,
    queryId: slot.queryId,
    queryIndex: slot.queryIndex,
    position: slot.position,
    depth: slot.depth,
    discount: slot.discount,
    state: 'filled',
    locked,
    receipt: receipt ?? null,
    assignment: {
      contentId: candidate.contentId,
      candidateId: candidate.candidateId,
      candidateIndex: candidate.candidateIndex,
      score: candidate.score,
      grade: candidate.grade ?? null,
      weight: candidate.score * slot.discount,
    },
  };
}

function publicReceipt(receipt) {
  if (!receipt) return null;
  return {
    queryId: receipt.queryId,
    position: receipt.position,
    contentId: receipt.contentId,
    receiptId: receipt.receiptId ?? null,
  };
}

/**
 * Produce the full current arrangement: accepted receipt positions stay
 * locked; every other position receives the canonical optimum of the
 * residual problem. Also computes the vacancy witness when filling all open
 * positions is impossible.
 */
export function assembleArrangement(round, lockBySlot, lockReceiptBySlot) {
  const residual = buildResidual(round, lockBySlot);
  const canonical = solveCanonical(residual);
  const localIndexByGlobal = new Map(residual.slotDefs.map((slot, index) => [slot.index, index]));

  const slots = round.slots.map((slot) => {
    const lockedContentId = lockBySlot.get(slot.index);
    if (lockedContentId !== undefined) {
      const query = round.queries[slot.queryIndex];
      const candidate = query.candidates.find((item) => item.contentId === lockedContentId);
      return slotEntry(slot, candidate, {
        locked: true,
        receipt: publicReceipt(lockReceiptBySlot.get(slot.index)),
      });
    }

    const localIndex = localIndexByGlobal.get(slot.index);
    const choice = canonical.choices.get(localIndex);
    if (!choice) return slotEntry(slot, null, { locked: false, receipt: null });

    const query = round.queries[slot.queryIndex];
    const candidate = query.candidates[choice.candidateIndex];
    return slotEntry(slot, candidate, { locked: false, receipt: null });
  });

  const filledSlots = slots.filter((slot) => slot.state === 'filled');
  const scoreTotal = filledSlots.reduce((sum, slot) => sum + slot.assignment.weight, 0);
  const lockedCount = lockBySlot.size;
  const openPositionCount = round.slots.length - lockedCount;
  const remainingFilled = filledSlots.length - lockedCount;

  const witness = residual.slotDefs.length > canonical.count
    ? findVacancyWitness(residual)
    : null;

  const queries = round.queries.map((query) => ({
    id: query.id,
    depth: query.depth,
    positions: slots.filter((slot) => slot.queryIndex === query.queryIndex),
  }));

  return {
    roundId: round.roundId,
    status: witness ? 'vacancy' : 'complete',
    totalPositions: round.slots.length,
    filledCount: filledSlots.length,
    emptyCount: round.slots.length - filledSlots.length,
    lockedCount,
    openPositionCount,
    remainingFilled,
    scoreTotal,
    witness,
    slots,
    queries,
  };
}
