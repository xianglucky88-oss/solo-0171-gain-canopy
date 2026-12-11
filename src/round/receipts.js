import { normalizeReceipt } from './register.js';

function hasReceiptShape(value) {
  return value && typeof value === 'object'
    && (value.queryId !== undefined || value.query !== undefined || value.qid !== undefined)
    && value.position !== undefined;
}

/**
 * A batch may be a plain array of receipts, a wrapper object such as
 * { receipts: [...] }, or a single receipt object.
 */
export function extractBatch(batch) {
  if (Array.isArray(batch)) return { receipts: batch };
  if (batch && typeof batch === 'object') {
    for (const key of ['receipts', 'group', 'batch', 'items']) {
      if (Array.isArray(batch[key])) return { receipts: batch[key] };
    }
    if (hasReceiptShape(batch)) return { receipts: [batch] };
    return { error: { code: 'invalid_batch', message: 'Receipt batch must be an array of receipts or { receipts: [...] }' } };
  }
  return { error: { code: 'invalid_batch', message: 'Receipt batch must be an array or an object' } };
}

function conflict(code, receipt, message, details = {}) {
  return {
    code,
    message,
    queryId: receipt?.queryId ?? null,
    position: Number.isInteger(receipt?.position) ? receipt.position : null,
    contentId: receipt?.contentId ?? null,
    ...details,
  };
}

function conflictOrder(round, item) {
  const query = round.index.queryById.get(item.queryId);
  const queryIndex = query ? query.queryIndex : Number.MAX_SAFE_INTEGER;
  const position = Number.isInteger(item.position) ? item.position : Number.MAX_SAFE_INTEGER;
  return queryIndex * 100000 + position;
}

/**
 * Validate one receipt group atomically against the accepted lock state and
 * against itself. Identical tuples inside the group collapse (identical
 * resends count once). Returns every conflict found so callers can report
 * all problems; the caller commits nothing when conflicts are non-empty.
 */
export function validateReceiptGroup(round, rawReceipts, state) {
  const conflicts = [];
  const normalized = [];

  for (const raw of rawReceipts) {
    const result = normalizeReceipt(raw);
    if (result.error) {
      conflicts.push({ ...result.error, queryId: result.error.queryId ?? null, position: result.error.position ?? null, contentId: result.error.contentId ?? null });
    } else {
      normalized.push(result.receipt);
    }
  }

  // Dedup identical receipts within the group (same query+position+content).
  const uniqueByKey = new Map();
  for (const receipt of normalized) {
    if (!uniqueByKey.has(receipt.key)) uniqueByKey.set(receipt.key, receipt);
  }

  const batchSlot = new Map();   // slot index -> contentId reported in this group
  const batchContent = new Map(); // contentId -> slot index reported in this group
  const resolvable = [];

  for (const receipt of uniqueByKey.values()) {
    const query = round.index.queryById.get(receipt.queryId);
    if (!query) {
      conflicts.push(conflict('unknown_query', receipt, `Unknown query id: ${receipt.queryId}`));
      continue;
    }

    if (receipt.position < 0 || receipt.position >= query.depth) {
      conflicts.push(conflict(
        'invalid_position',
        receipt,
        `Position ${receipt.position} is outside the depth ${query.depth} of query ${query.id}`,
      ));
      continue;
    }

    const slotIndex = round.index.slotByQueryPosition.get(`${query.queryIndex}:${receipt.position}`);
    const knownContents = round.index.contentByQuery.get(query.id);
    const candidateKnown = knownContents.has(receipt.contentId);
    if (!candidateKnown) {
      conflicts.push(conflict(
        'unknown_candidate',
        receipt,
        `Content ${receipt.contentId} is not a registered candidate of query ${query.id}`,
      ));
    }

    const lockedContent = state.lockBySlot.get(slotIndex);
    let isResend = false;
    if (lockedContent !== undefined) {
      if (lockedContent === receipt.contentId) {
        isResend = true;
      } else {
        conflicts.push(conflict(
          'position_conflict',
          receipt,
          `Slot ${query.id}#${receipt.position} already displays ${lockedContent}; receipt reports ${receipt.contentId}`,
          { scope: 'locked', lockedContent },
        ));
      }
    } else {
      const batchContentAtSlot = batchSlot.get(slotIndex);
      if (batchContentAtSlot !== undefined && batchContentAtSlot !== receipt.contentId) {
        conflicts.push(conflict(
          'position_conflict',
          receipt,
          `Slot ${query.id}#${receipt.position} is reported with different contents in the same receipt group`,
          { scope: 'batch', otherContent: batchContentAtSlot },
        ));
      }
      batchSlot.set(slotIndex, receipt.contentId);
    }

    const lockedSlot = state.lockByContent.get(receipt.contentId);
    if (lockedSlot !== undefined && lockedSlot !== slotIndex) {
      const lockedSlotRef = round.slots[lockedSlot];
      conflicts.push(conflict(
        'duplicate_content',
        receipt,
        `Content ${receipt.contentId} is already displayed at ${lockedSlotRef.key}`,
        { scope: 'locked', lockedSlot: lockedSlotRef.key },
      ));
    }

    const batchSlotForContent = batchContent.get(receipt.contentId);
    if (batchSlotForContent !== undefined && batchSlotForContent !== slotIndex) {
      const otherSlot = round.slots[batchSlotForContent];
      conflicts.push(conflict(
        'duplicate_content',
        receipt,
        `Content ${receipt.contentId} is reported at both ${otherSlot.key} and ${round.slots[slotIndex].key} in this group`,
        { scope: 'batch', otherSlot: otherSlot.key },
      ));
    }
    batchContent.set(receipt.contentId, slotIndex);

    resolvable.push({ receipt, slotIndex, isResend });
  }

  conflicts.sort((left, right) => {
    const orderDiff = conflictOrder(round, left) - conflictOrder(round, right);
    if (orderDiff !== 0) return orderDiff;
    if (left.code !== right.code) return left.code < right.code ? -1 : 1;
    return String(left.contentId ?? '').localeCompare(String(right.contentId ?? ''));
  });

  return { conflicts, uniqueReceipts: [...uniqueByKey.values()], resolvable };
}
