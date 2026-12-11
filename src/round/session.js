import { normalizeRound } from './register.js';
import { assembleArrangement } from './optimize.js';
import { evaluateRoundQuality } from './quality.js';
import { extractBatch, validateReceiptGroup } from './receipts.js';

function publicReceipt(receipt) {
  return {
    queryId: receipt.queryId,
    position: receipt.position,
    contentId: receipt.contentId,
    receiptId: receipt.receiptId,
  };
}

/**
 * Stateful round session.
 *
 * The accepted state is exactly the cumulative set of legal receipts:
 * each accepted receipt locks its (query, position) display and consumes
 * its content for the whole round. Submitting the same valid receipt set in
 * any batch partition or order therefore reconstructs the same remaining
 * arrangement, vacancy witness and final quality.
 */
export function createRoundSession(registration) {
  const round = normalizeRound(registration);

  const acceptedByKey = new Map(); // canonical receipt key -> receipt
  const lockBySlot = new Map();    // slot index -> contentId
  const lockReceiptBySlot = new Map(); // slot index -> receipt

  let plan = buildPlan();

  function buildPlan() {
    const arrangement = assembleArrangement(round, lockBySlot, lockReceiptBySlot);
    return { ...arrangement, quality: evaluateRoundQuality(round, arrangement) };
  }

  function submit(batchInput) {
    const extracted = extractBatch(batchInput);
    if (extracted.error) {
      return { ok: false, conflicts: [extracted.error], plan };
    }

    const state = { lockBySlot, lockByContent: new Map() };
    for (const [slotIndex, contentId] of lockBySlot) {
      state.lockByContent.set(contentId, slotIndex);
    }

    const validation = validateReceiptGroup(round, extracted.receipts, state);
    if (validation.conflicts.length > 0) {
      // Atomic group rejection: the previous valid arrangement is retained.
      return { ok: false, conflicts: validation.conflicts, plan };
    }

    const committed = [];
    const resent = [];
    for (const { receipt, slotIndex } of validation.resolvable) {
      if (acceptedByKey.has(receipt.key)) {
        resent.push(publicReceipt(receipt));
        continue;
      }
      acceptedByKey.set(receipt.key, receipt);
      lockBySlot.set(slotIndex, receipt.contentId);
      lockReceiptBySlot.set(slotIndex, receipt);
      committed.push(publicReceipt(receipt));
    }

    plan = buildPlan();
    return {
      ok: true,
      committed,
      resent,
      acceptedCount: acceptedByKey.size,
      plan,
    };
  }

  return Object.freeze({
    round,
    submit,
    getPlan: () => plan,
    getQuality: () => plan.quality,
    acceptedReceipts: () => [...acceptedByKey.values()].map(publicReceipt),
    lockCount: () => lockBySlot.size,
  });
}

/** Convenience: the canonical optimal arrangement of a registration with no receipts. */
export function planRound(registration) {
  return createRoundSession(registration).getPlan();
}

/**
 * Run several receipt batches against one fresh session and return every
 * batch result plus the final plan/quality. Used by callers (and tests) to
 * check batch-partition invariance on the same valid receipt set.
 */
export function runRoundBatches(registration, batches) {
  const session = createRoundSession(registration);
  const batchResults = [];
  for (const batch of batches ?? []) {
    batchResults.push(session.submit(batch));
  }
  return {
    ok: batchResults.every((result) => result.ok),
    batchResults,
    acceptedReceipts: session.acceptedReceipts(),
    plan: session.getPlan(),
    quality: session.getQuality(),
  };
}
