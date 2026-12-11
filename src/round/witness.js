import { maxMatchingCount } from './flow.js';

function popcountBigInt(value) {
  let count = 0;
  let current = value;
  while (current !== 0n) {
    current &= current - 1n;
    count += 1;
  }
  return count;
}

/**
 * Find the lexicographically first minimum-cardinality Hall-deficient set of
 * still-open positions in the residual graph.
 *
 * A witness W satisfies |N(W)| < |W|, i.e. those positions cannot all be
 * filled with distinct still-usable contents. Group sizes are tested from
 * smallest to largest and index tuples are enumerated in canonical
 * (query order, position) lexicographic order, so the first hit is exactly
 * the required tie-break winner.
 *
 * `residual` is { slotDefs, contentDefs, edges } as built by optimize.js;
 * each edge uses local slot/content indices.
 */
export function findVacancyWitness(residual) {
  const { slotDefs, contentDefs, edges } = residual;
  const slotCount = slotDefs.length;
  if (slotCount === 0) return null;

  const neighborMasks = new Array(slotCount).fill(0n);
  for (const edge of edges) {
    neighborMasks[edge.si] |= 1n << BigInt(edge.ci);
  }

  // If every open slot can be matched, no Hall witness exists.
  if (maxMatchingCount(slotCount, contentDefs.length, edges) === slotCount) {
    return null;
  }

  const findForSize = (size) => {
    const chosen = [];
    const search = (start, depth, mask) => {
      // The neighbor union is monotone. Once it already has at least `size`
      // contents, no completion of this group can satisfy |N(W)| < |W|.
      if (popcountBigInt(mask) >= size) return null;
      if (depth === size) return chosen.slice();

      const remaining = size - depth;
      for (let index = start; index <= slotCount - remaining; index += 1) {
        chosen.push(index);
        const hit = search(index + 1, depth + 1, mask | neighborMasks[index]);
        if (hit) return hit;
        chosen.pop();
      }
      return null;
    };
    return search(0, 0, 0n);
  };

  for (let size = 1; size <= slotCount; size += 1) {
    const indices = findForSize(size);
    if (!indices) continue;

    let mask = 0n;
    for (const index of indices) mask |= neighborMasks[index];

    const positions = indices.map((localIndex) => {
      const slot = slotDefs[localIndex];
      return {
        key: slot.key,
        queryId: slot.queryId,
        queryIndex: slot.queryIndex,
        position: slot.position,
      };
    });

    const contents = [];
    for (let contentIndex = 0; contentIndex < contentDefs.length; contentIndex += 1) {
      if ((mask >> BigInt(contentIndex)) & 1n) {
        contents.push(contentDefs[contentIndex].contentId);
      }
    }

    return {
      positionCount: indices.length,
      contentCount: contents.length,
      positions,
      contents,
    };
  }

  // A deficient graph (max matching < slot count) always has the whole
  // slot set as a witness, so this is unreachable.
  return null;
}
