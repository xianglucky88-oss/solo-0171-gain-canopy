import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planRound,
  createRoundSession,
  runRoundBatches,
  normalizeRound,
} from '../src/index.js';
import { discount } from '../src/objective/discount.js';

const R1 = 1 / Math.log2(3);
const close = (actual, expected, tolerance = 1e-9) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} !~ ${expected}`);

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const boardIds = (plan) => plan.slots.map((slot) => (slot.state === 'filled' ? slot.assignment.contentId : null));
const boardCandidateIndices = (plan) => plan.slots.map((slot) => (slot.state === 'filled' ? slot.assignment.candidateIndex : null));
const projection = (plan) => JSON.stringify({
  board: plan.slots.map((slot) => [
    slot.key,
    slot.state,
    slot.assignment?.contentId ?? null,
    slot.locked,
    slot.assignment?.candidateIndex ?? null,
  ]),
  witness: plan.witness
    ? {
        keys: plan.witness.positions.map((position) => position.key),
        contents: plan.witness.contents,
        positionCount: plan.witness.positionCount,
        contentCount: plan.witness.contentCount,
      }
    : null,
  scoreTotal: plan.scoreTotal,
  qualityValue: plan.quality.value,
  numerator: plan.quality.numerator,
  denominator: plan.quality.denominator,
});

test('scheduling weights reuse the project position discount', () => {
  assert.equal(discount(0, 2), 1);
  close(discount(1, 2), R1);
  const plan = planRound({
    queries: [{ id: 'q', depth: 2, candidates: [
      { contentId: 'A', score: 2, grade: 1 },
      { contentId: 'B', score: 1, grade: 0 },
    ] }],
  });
  assert.equal(plan.slots[0].discount, 1);
  close(plan.slots[1].discount, R1);
  close(plan.scoreTotal, 2 + R1);
});

test('joint optimum fills all slots and maximizes discounted score (hand case)', () => {
  const round = {
    queries: [
      { id: 'q1', depth: 2, candidates: [
        { contentId: 'A', score: 10, grade: 3 },
        { contentId: 'B', score: 8, grade: 2 },
        { contentId: 'C', score: 1, grade: 0 },
      ] },
      { id: 'q2', depth: 2, candidates: [
        { contentId: 'A', score: 9, grade: 3 },
        { contentId: 'D', score: 7, grade: 1 },
        { contentId: 'E', score: 6, grade: 1 },
      ] },
    ],
  };
  const plan = planRound(round);
  assert.equal(plan.status, 'complete');
  assert.equal(plan.filledCount, 4);
  assert.deepEqual(boardIds(plan), ['A', 'B', 'D', 'E']);
  assert.deepEqual(boardCandidateIndices(plan), [0, 1, 1, 2]);
  close(plan.scoreTotal, 10 + 8 * R1 + 7 + 6 * R1);

  // Round denominator is the un-locked, uniqueness-constrained relevance optimum:
  // A at q2#0 (7), B at q1#0 (3), E at q2#1 (gain 1 * R1).
  close(plan.quality.denominator, 7 + 3 + R1);
  close(plan.quality.numerator, 7 + 3 * R1 + 1 + R1);
  close(plan.quality.value, (8 + 4 * R1) / (10 + R1));
});

test('tie-break is lexicographic by query, position and original candidate order', () => {
  // Equal scores inside one query: original prefix order wins.
  const oneQuery = planRound({
    queries: [{ id: 'q', depth: 2, candidates: [
      { contentId: 'A', score: 1 }, { contentId: 'B', score: 1 }, { contentId: 'C', score: 1 },
    ] }],
  });
  assert.deepEqual(boardIds(oneQuery), ['A', 'B']);
  assert.deepEqual(boardCandidateIndices(oneQuery), [0, 1]);

  // Shared content tie across queries: earliest candidate at the first slot wins.
  const shared = planRound({
    queries: [
      { id: 'q1', depth: 1, candidates: [{ contentId: 'A', score: 1 }, { contentId: 'B', score: 1 }] },
      { id: 'q2', depth: 1, candidates: [{ contentId: 'A', score: 1 }, { contentId: 'C', score: 1 }] },
    ],
  });
  assert.deepEqual(boardIds(shared), ['A', 'C']);

  // Scarce slots with an equivalent empty choice: empties fall after candidates
  // and the highest-discount positions keep the earliest candidates.
  const scarce = planRound({
    queries: [{ id: 'q', depth: 3, candidates: [
      { contentId: 'A', score: 1 }, { contentId: 'B', score: 1 },
    ] }],
  });
  assert.deepEqual(boardIds(scarce), ['A', 'B', null]);
  assert.equal(scarce.emptyCount, 1);
});

test('lexicographic tie-break skips an early candidate that cannot extend the optimum', () => {
  const round = {
    queries: [
      { id: 'q1', depth: 1, candidates: [
        { contentId: 'X', score: 100 }, { contentId: 'Y', score: 1 },
      ] },
      { id: 'q2', depth: 2, candidates: [
        { contentId: 'X', score: 100 }, { contentId: 'Z', score: 1 },
      ] },
    ],
  };
  const plan = planRound(round);
  // Maximum fill 3 forces q2 to consume both X and Z, leaving Y for q1.
  assert.deepEqual(boardIds(plan), ['Y', 'X', 'Z']);
  close(plan.scoreTotal, 1 + 100 + R1);
});

test('receipts lock displays, identical resends count once, and conflicts retain the prior plan', () => {
  const round = {
    queries: [
      { id: 'q1', depth: 2, candidates: [
        { contentId: 'A', score: 10, grade: 3 }, { contentId: 'B', score: 8, grade: 2 },
      ] },
      { id: 'q2', depth: 1, candidates: [{ contentId: 'A', score: 9, grade: 3 }, { contentId: 'D', score: 7, grade: 1 }] },
    ],
  };
  const session = createRoundSession(round);
  const initialProjection = projection(session.getPlan());

  const first = session.submit([{ queryId: 'q1', position: 0, contentId: 'A' }]);
  assert.equal(first.ok, true);
  assert.equal(first.committed.length, 1);
  assert.equal(first.acceptedCount, 1);
  assert.equal(session.lockCount(), 1);
  assert.equal(session.getPlan().slots[0].locked, true);
  assert.equal(session.getPlan().slots[0].assignment.contentId, 'A');
  // The locked content is consumed globally: q2 cannot be arranged with A.
  assert.equal(session.getPlan().slots[2].assignment.contentId, 'D');

  // Identical resend is counted once.
  const resend = session.submit([{ queryId: 'q1', position: 0, contentId: 'A' }]);
  assert.equal(resend.ok, true);
  assert.equal(resend.resent.length, 1);
  assert.equal(resend.committed.length, 0);
  assert.equal(resend.acceptedCount, 1);
  assert.deepEqual(projection(session.getPlan()), projection(resend.plan));

  // Conflict group: different content at a locked slot + duplicate display.
  const conflict = session.submit([
    { queryId: 'q1', position: 0, contentId: 'B' },
    { queryId: 'q2', position: 0, contentId: 'A' },
  ]);
  assert.equal(conflict.ok, false);
  const codes = conflict.conflicts.map((item) => item.code);
  assert.ok(codes.includes('position_conflict'));
  assert.ok(codes.includes('duplicate_content'));
  assert.deepEqual(projection(conflict.plan), projection(session.getPlan()));
  assert.equal(session.lockCount(), 1);

  // A rejected receipt is not remembered: the same tuple alone is legal now
  // (q1#0=B would conflict with the lock though); use a fresh valid one.
  const q2Receipt = session.submit([{ queryId: 'q2', position: 0, contentId: 'D' }]);
  assert.equal(q2Receipt.ok, true);
  assert.equal(session.acceptedReceipts().length, 2);

  // First plan object was never mutated by later submissions.
  assert.notEqual(initialProjection, projection(session.getPlan()));
});

test('every conflict kind is reported with structured codes', () => {
  const round = normalizeRound({
    queries: [{ id: 'q1', depth: 2, candidates: [
      { contentId: 'A', score: 1 }, { contentId: 'B', score: 1 },
    ] }],
  });
  const session = createRoundSession(round);

  const unknownQuery = session.submit([{ queryId: 'nope', position: 0, contentId: 'A' }]);
  assert.equal(unknownQuery.ok, false);
  assert.ok(unknownQuery.conflicts.some((c) => c.code === 'unknown_query'));

  const badPosition = session.submit([{ queryId: 'q1', position: 5, contentId: 'A' }]);
  assert.ok(badPosition.conflicts.some((c) => c.code === 'invalid_position'));

  const unknownCandidate = session.submit([{ queryId: 'q1', position: 0, contentId: 'GHOST' }]);
  assert.ok(unknownCandidate.conflicts.some((c) => c.code === 'unknown_candidate'));

  const withinGroupSlot = session.submit([
    { queryId: 'q1', position: 0, contentId: 'A' },
    { queryId: 'q1', position: 0, contentId: 'B' },
  ]);
  assert.ok(withinGroupSlot.conflicts.some((c) => c.code === 'position_conflict' && c.scope === 'batch'));
  assert.equal(session.lockCount(), 0);

  const withinGroupDuplicate = session.submit([
    { queryId: 'q1', position: 0, contentId: 'A' },
    { queryId: 'q1', position: 1, contentId: 'A' },
  ]);
  assert.ok(withinGroupDuplicate.conflicts.some((c) => c.code === 'duplicate_content' && c.scope === 'batch'));
  assert.equal(session.lockCount(), 0);

  // Wrapper and single-receipt batch shapes are accepted.
  assert.equal(session.submit({ receipts: [{ queryId: 'q1', position: 0, contentId: 'A' }] }).ok, true);
  assert.equal(session.submit({ queryId: 'q1', position: 1, contentId: 'B' }).ok, true);
});

test('vacancy witness is the minimum canonical Hall-deficient group', () => {
  const round = {
    queries: [
      { id: 'q1', depth: 2, candidates: [
        { contentId: 'A', score: 1, grade: 1 }, { contentId: 'B', score: 1, grade: 1 },
      ] },
      { id: 'q2', depth: 1, candidates: [{ contentId: 'A', score: 1, grade: 1 }] },
    ],
  };

  const initial = planRound(round);
  assert.equal(initial.status, 'vacancy');
  assert.deepEqual(initial.witness.positions.map((p) => p.key), ['q1#0', 'q1#1', 'q2#0']);
  assert.deepEqual(initial.witness.contents, ['A', 'B']);
  assert.equal(initial.witness.positionCount, 3);

  const result = runRoundBatches(round, [[{ queryId: 'q1', position: 0, contentId: 'A' }]]);
  assert.equal(result.ok, true);
  const witness = result.plan.witness;
  assert.equal(witness.positionCount, 1);
  assert.deepEqual(witness.positions.map((p) => p.key), ['q2#0']);
  assert.deepEqual(witness.contents, []);
  assert.deepEqual(boardIds(result.plan), ['A', 'B', null]);
});

test('final quality uses project gains/discounts, ignores locks for denominator, and nulls at zero', () => {
  const roundWithGrades = {
    queries: [
      { id: 'q1', depth: 2, candidates: [
        { contentId: 'A', score: 10, grade: 3 }, { contentId: 'B', score: 8, grade: 2 },
      ] },
      { id: 'q2', depth: 1, candidates: [{ contentId: 'A', score: 9, grade: 3 }] },
    ],
  };
  const locked = runRoundBatches(roundWithGrades, [
    [{ queryId: 'q1', position: 0, contentId: 'A' }],
  ]);
  // Full-registration ideal: q1#0=B (gain 3), q2#0=A (gain 7) -> denominator 10.
  close(locked.quality.denominator, 10);
  // Actual board: A locked at q1#0 -> 7; q1#1=B -> 3*R1; q2#0 empty (A consumed).
  close(locked.quality.numerator, 7 + 3 * R1);
  close(locked.quality.value, (7 + 3 * R1) / 10);

  const zero = planRound({
    queries: [{ id: 'qz', depth: 2, candidates: [
      { contentId: 'Z1', score: 0.5, grade: 0 }, { contentId: 'Z2', score: -1, grade: 0 },
    ] }],
  });
  assert.equal(zero.quality.value, null);
  assert.equal(zero.quality.reason, 'zero_denominator');
  assert.equal(zero.quality.denominator, 0);

  const unlabeled = planRound({
    queries: [{ id: 'q', depth: 1, candidates: [{ contentId: 'A', score: 1 }] }],
  });
  assert.equal(unlabeled.quality.value, null);
  assert.equal(unlabeled.quality.reason, 'missing_relevance_labels');
});

test('registration validation rejects malformed rounds', () => {
  assert.throws(() => planRound({ queries: [] }), RangeError);
  assert.throws(() => planRound({ queries: [{ id: 'q', depth: 1, candidates: [] }] }), RangeError);
  assert.throws(() => planRound({ queries: [
    { id: 'q', depth: 0, candidates: [{ contentId: 'A', score: 1 }] },
  ] }), RangeError);
  assert.throws(() => planRound({ queries: [
    { id: 'q', depth: 1, candidates: [{ contentId: 'A', score: Number.NaN }] },
  ] }), RangeError);
  assert.throws(() => planRound({ queries: [
    { id: 'q', depth: 1, candidates: [{ contentId: 'A', score: 1, grade: 17 }] },
  ] }), RangeError);
  assert.throws(() => planRound({ queries: [
    { id: 'q', depth: 1, candidates: [
      { contentId: 'A', score: 1, grade: 1 },
      { contentId: 'B', score: 1 },
    ] },
  ] }), RangeError);
  assert.throws(() => planRound({ queries: [
    { id: 'q', depth: 1, candidates: [{ contentId: 'A', score: 1 }] },
    { id: 'q', depth: 1, candidates: [{ contentId: 'B', score: 1 }] },
  ] }), RangeError);
  assert.throws(() => planRound({ queries: [{ id: 'q', depth: 1, candidates: [
    { contentId: 'A', score: 1 }, { contentId: 'A', score: 2 },
  ] }] }), RangeError);

  const valid = planRound({ queries: [{ id: 'q', depth: 1, candidates: [{ contentId: 'A', score: 0 }] }] });
  assert.equal(valid.filledCount, 1);
});

// ---- randomized oracles -----------------------------------------------------

function randomRound(rng) {
  const queryCount = 1 + Math.floor(rng() * 3);
  const poolSize = 2 + Math.floor(rng() * 3);
  const pool = Array.from({ length: poolSize }, (_, i) => `C${i}`);
  const queries = [];
  let totalSlots = 0;
  for (let qi = 0; qi < queryCount; qi += 1) {
    const depth = 1 + Math.floor(rng() * 3);
    totalSlots += depth;
    const candidateCount = 1 + Math.floor(rng() * Math.min(4, poolSize));
    const shuffled = [...pool].sort(() => rng() - 0.5).slice(0, candidateCount);
    queries.push({
      id: `q${qi}`,
      depth,
      candidates: shuffled.map((contentId) => ({
        contentId,
        score: Math.floor(rng() * 7) - 3,
        grade: Math.floor(rng() * 4),
      })),
    });
  }
  return { round: { queries }, totalSlots };
}

/** Independent brute-force optimum with the spec's lexicographic tie rule. */
function bruteOptimal(round) {
  const slots = round.slots;
  const queryCandidates = round.queries.map((query) => query.candidates);
  const preferenceRank = (slot, candidateIndex) => candidateIndex; // -1 empty handled separately

  let best = null;
  const sequence = new Array(slots.length);

  const lexBetter = (candidateSequence, bestSequence) => {
    for (let i = 0; i < slots.length; i += 1) {
      const a = candidateSequence[i] === null ? Number.MAX_SAFE_INTEGER : preferenceRank(slots[i], candidateSequence[i]);
      const b = bestSequence[i] === null ? Number.MAX_SAFE_INTEGER : preferenceRank(slots[i], bestSequence[i]);
      if (a !== b) return a < b;
    }
    return false;
  };

  const enumerate = (slotIndex, usedContents) => {
    if (slotIndex === slots.length) {
      const chosen = [];
      const used = new Set();
      let count = 0;
      let weight = 0;
      for (let i = 0; i < slots.length; i += 1) {
        const candidateIndex = sequence[i];
        if (candidateIndex === -1) {
          chosen.push(null);
          continue;
        }
        const candidate = queryCandidates[slots[i].queryIndex][candidateIndex];
        if (used.has(candidate.contentId)) return;
        used.add(candidate.contentId);
        chosen.push(candidateIndex);
        count += 1;
        weight += candidate.score * slots[i].discount;
      }
      const candidateSolution = { sequence: chosen, count, weight };
      if (!best) {
        best = candidateSolution;
        return;
      }
      if (count > best.count) {
        best = candidateSolution;
      } else if (count === best.count) {
        const scale = Math.max(1, Math.abs(weight), Math.abs(best.weight));
        if (weight > best.weight + 1e-9 * scale) {
          best = candidateSolution;
        } else if (Math.abs(weight - best.weight) <= 1e-9 * scale && lexBetter(chosen, best.sequence)) {
          best = candidateSolution;
        }
      }
      return;
    }

    const query = round.queries[slots[slotIndex].queryIndex];
    for (let candidateIndex = 0; candidateIndex < query.candidates.length; candidateIndex += 1) {
      sequence[slotIndex] = candidateIndex;
      enumerate(slotIndex + 1, usedContents);
    }
    sequence[slotIndex] = -1;
    enumerate(slotIndex + 1, usedContents);
  };

  enumerate(0, new Set());
  return best;
}

test('random small rounds match the brute-force optimum and canonical tie-break', () => {
  const rng = mulberry32(20261210);
  let cases = 0;
  for (let iteration = 0; iteration < 240 && cases < 120; iteration += 1) {
    const { round: rawRound, totalSlots } = randomRound(rng);
    if (totalSlots > 6) continue;
    const round = normalizeRound(rawRound);
    const oracle = bruteOptimal(round);
    const plan = planRound(rawRound);

    assert.equal(plan.filledCount, oracle.count, `fill count mismatch on ${JSON.stringify(rawRound)}`);
    close(plan.scoreTotal, oracle.weight, 1e-8);
    assert.deepEqual(
      boardCandidateIndices(plan),
      oracle.sequence,
      `canonical sequence mismatch on ${JSON.stringify(rawRound)}`,
    );

    // Global uniqueness and registration compliance of the emitted board.
    const seen = new Set();
    for (const slot of plan.slots) {
      if (slot.state === 'filled') {
        assert.ok(round.index.contentByQuery.get(slot.queryId).has(slot.assignment.contentId));
        assert.ok(!seen.has(slot.assignment.contentId), 'content repeated in final board');
        seen.add(slot.assignment.contentId);
      }
    }
    cases += 1;
  }
  assert.ok(cases >= 80, `only ran ${cases} random optimizer cases`);
});

/** Brute-force unconstrained maximum relevance gain (any fill cardinality). */
function bruteMaxRelevance(round) {
  const slots = round.slots;
  const queryCandidates = round.queries.map((query) => query.candidates);
  const sequence = new Array(slots.length);
  let best = 0;
  const enumerate = (slotIndex, usedContents, weight) => {
    if (slotIndex === slots.length) {
      best = Math.max(best, weight);
      return;
    }
    const query = round.queries[slots[slotIndex].queryIndex];
    for (let candidateIndex = 0; candidateIndex < query.candidates.length; candidateIndex += 1) {
      const candidate = query.candidates[candidateIndex];
      if (usedContents.has(candidate.contentId)) continue;
      usedContents.add(candidate.contentId);
      enumerate(
        slotIndex + 1,
        usedContents,
        weight + (2 ** candidate.grade - 1) * slots[slotIndex].discount,
      );
      usedContents.delete(candidate.contentId);
    }
    enumerate(slotIndex + 1, usedContents, weight); // leave the slot empty
  };
  enumerate(0, new Set(), 0);
  return best;
}

test('round relevance denominator matches brute-force unique max gain', () => {
  const rng = mulberry32(31337);
  let cases = 0;
  for (let iteration = 0; iteration < 160 && cases < 70; iteration += 1) {
    const { round: rawRound, totalSlots } = randomRound(rng);
    if (totalSlots > 6) continue;
    const round = normalizeRound(rawRound);
    const plan = planRound(rawRound);
    const expected = bruteMaxRelevance(round);
    close(plan.quality.denominator, expected, 1e-8);
    assert.ok(plan.quality.denominator >= plan.quality.numerator - 1e-9);
    cases += 1;
  }
  assert.ok(cases >= 50, `only ran ${cases} denominator cases`);
});

function randomValidReceipts(rng, round) {
  const slots = [...round.slots];
  for (let i = slots.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [slots[i], slots[j]] = [slots[j], slots[i]];
  }
  const picked = slots.slice(0, Math.floor(rng() * (slots.length + 1)));
  const usedContents = new Set();
  const receipts = [];
  for (const slot of picked) {
    const query = round.queries[slot.queryIndex];
    const available = query.candidates.filter((candidate) => !usedContents.has(candidate.contentId));
    if (available.length === 0) continue;
    const candidate = available[Math.floor(rng() * available.length)];
    usedContents.add(candidate.contentId);
    receipts.push({ queryId: slot.queryId, position: slot.position, contentId: candidate.contentId });
  }
  return receipts;
}

function bruteWitness(round, receipts) {
  const lockedSlotIndex = new Map();
  const lockedContents = new Set();
  for (const receipt of receipts) {
    const query = round.index.queryById.get(receipt.queryId);
    const slotIndex = round.index.slotByQueryPosition.get(`${query.queryIndex}:${receipt.position}`);
    lockedSlotIndex.set(slotIndex, receipt.contentId);
    lockedContents.add(receipt.contentId);
  }
  const openSlots = round.slots.filter((slot) => !lockedSlotIndex.has(slot.index));
  const availableContents = round.contents.filter((content) => !lockedContents.has(content.contentId));
  const contentIndex = new Map(availableContents.map((content, index) => [content.contentId, index]));
  const masks = openSlots.map((slot) => {
    let mask = 0n;
    for (const candidate of round.queries[slot.queryIndex].candidates) {
      const ci = contentIndex.get(candidate.contentId);
      if (ci !== undefined) mask |= 1n << BigInt(ci);
    }
    return mask;
  });
  const popcount = (value) => {
    let count = 0;
    let current = value;
    while (current) { current &= current - 1n; count += 1; }
    return count;
  };
  for (let size = 1; size <= openSlots.length; size += 1) {
    const chosen = [];
    const search = (start, depth, mask) => {
      if (depth === size) return popcount(mask) < size ? chosen.slice() : null;
      const need = size - depth;
      for (let i = start; i <= openSlots.length - need; i += 1) {
        chosen.push(i);
        const hit = search(i + 1, depth + 1, mask | masks[i]);
        if (hit) return hit;
        chosen.pop();
      }
      return null;
    };
    const indices = search(0, 0, 0n);
    if (indices) {
      const mask = indices.reduce((acc, i) => acc | masks[i], 0n);
      const contents = availableContents.filter((_, ci) => (mask >> BigInt(ci)) & 1n).map((c) => c.contentId);
      return { keys: indices.map((i) => openSlots[i].key), contents };
    }
  }
  return null;
}

test('vacancy witnesses after random valid receipt sets match the brute-force minimum', () => {
  const rng = mulberry32(777);
  let cases = 0;
  for (let iteration = 0; iteration < 200 && cases < 80; iteration += 1) {
    const { round: rawRound, totalSlots } = randomRound(rng);
    if (totalSlots > 7) continue;
    const round = normalizeRound(rawRound);
    const receipts = randomValidReceipts(rng, round);
    const result = runRoundBatches(rawRound, [receipts]);
    assert.equal(result.ok, true, `random receipts should all be legal: ${JSON.stringify(receipts)}`);
    const expected = bruteWitness(round, receipts);
    const actual = result.plan.witness
      ? { keys: result.plan.witness.positions.map((p) => p.key), contents: result.plan.witness.contents }
      : null;
    assert.deepEqual(actual, expected, `witness mismatch round=${JSON.stringify(rawRound)} receipts=${JSON.stringify(receipts)}`);
    cases += 1;
  }
  assert.ok(cases >= 50, `only ran ${cases} witness cases`);
});

test('same valid receipt set yields identical plan, witness and quality across batch cuts', () => {
  const rng = mulberry32(424242);
  for (let iteration = 0; iteration < 60; iteration += 1) {
    const { round: rawRound, totalSlots } = randomRound(rng);
    if (totalSlots > 7) continue;
    const round = normalizeRound(rawRound);
    const receipts = randomValidReceipts(rng, round);
    if (receipts.length === 0) continue;

    const whole = runRoundBatches(rawRound, [receipts]);
    const singlesForward = runRoundBatches(rawRound, receipts.map((receipt) => [receipt]));
    const singlesReversed = runRoundBatches(rawRound, [...receipts].reverse().map((receipt) => [receipt]));

    // Random contiguous cuts.
    const cuts = [];
    let cursor = 0;
    while (cursor < receipts.length) {
      const span = 1 + Math.floor(rng() * Math.max(1, receipts.length - cursor));
      cuts.push(receipts.slice(cursor, cursor + span));
      cursor += span;
    }
    const cutRun = runRoundBatches(rawRound, cuts);

    // Random grouping into batches (order preserved within groups).
    const groups = new Map();
    for (const receipt of receipts) {
      const groupId = Math.floor(rng() * 3);
      if (!groups.has(groupId)) groups.set(groupId, []);
      groups.get(groupId).push(receipt);
    }
    const groupedRun = runRoundBatches(rawRound, [...groups.values()]);

    const expected = projection(whole.plan);
    assert.equal(projection(singlesForward.plan), expected, `forward singles differ: ${JSON.stringify(rawRound)}`);
    assert.equal(projection(singlesReversed.plan), expected, `reversed singles differ: ${JSON.stringify(rawRound)}`);
    assert.equal(projection(cutRun.plan), expected, `contiguous cuts differ: ${JSON.stringify(rawRound)}`);
    assert.equal(projection(groupedRun.plan), expected, `random groups differ: ${JSON.stringify(rawRound)}`);
    assert.ok(whole.batchResults.every((r) => r.ok));
    assert.ok(cutRun.batchResults.every((r) => r.ok));
    assert.ok(groupedRun.batchResults.every((r) => r.ok));
  }
});

test('a rejected mixed batch never partially locks receipts', () => {
  const round = {
    queries: [{ id: 'q', depth: 2, candidates: [
      { contentId: 'A', score: 1 }, { contentId: 'B', score: 1 }, { contentId: 'C', score: 1 },
    ] }],
  };
  const session = createRoundSession(round);
  const before = projection(session.getPlan());
  const result = session.submit([
    { queryId: 'q', position: 0, contentId: 'A' },
    { queryId: 'q', position: 1, contentId: 'GHOST' },
  ]);
  assert.equal(result.ok, false);
  assert.equal(session.lockCount(), 0);
  assert.deepEqual(projection(session.getPlan()), before);
  // The otherwise-valid receipt can still be accepted in a later group.
  assert.equal(session.submit([{ queryId: 'q', position: 0, contentId: 'A' }]).ok, true);
  assert.equal(session.lockCount(), 1);
});
