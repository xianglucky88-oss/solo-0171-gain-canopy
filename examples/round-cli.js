#!/usr/bin/env node
// JSON entry point for the whole-round joint scheduler.
//
// Usage:
//   node examples/round-cli.js round.json
//   cat round.json | node examples/round-cli.js
//
// Input is either a round registration:
//   { "roundId": "...", "queries": [ { "id", "depth", "candidates": [
//       { "contentId", "score", "grade?" } ] } ] }
// or a round plus receipt batches:
//   { "round": { ...registration... },
//     "batches": [ [ { "queryId", "position", "contentId" }, ... ], ... ] }
//
// The printed JSON is the same plan/quality/witness contract as the library
// API, so different batch partitions can be diffed directly.

import { readFile } from 'node:fs/promises';
import { planRound, runRoundBatches } from '../src/index.js';

async function readInput() {
  const path = process.argv[2];
  if (path) return readFile(path, 'utf8');
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

function batchSummary(results) {
  return results.map((result) => ({
    ok: result.ok,
    conflicts: result.conflicts ?? [],
    committed: result.committed ?? [],
    resent: result.resent ?? [],
    acceptedCount: result.acceptedCount ?? null,
  }));
}

try {
  const raw = await readInput();
  const input = JSON.parse(raw);

  if (input && Array.isArray(input.batches)) {
    const result = runRoundBatches(input.round ?? input, input.batches);
    console.log(JSON.stringify({
      ok: result.ok,
      batches: batchSummary(result.batchResults),
      acceptedReceipts: result.acceptedReceipts,
      plan: result.plan,
    }, null, 2));
  } else if (input && Array.isArray(input.receipts)) {
    const result = runRoundBatches(input.round ?? input, [input.receipts]);
    console.log(JSON.stringify({
      ok: result.ok,
      batches: batchSummary(result.batchResults),
      acceptedReceipts: result.acceptedReceipts,
      plan: result.plan,
    }, null, 2));
  } else {
    const plan = planRound(input);
    console.log(JSON.stringify({ ok: true, plan }, null, 2));
  }
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: { name: error.name, message: error.message } }, null, 2));
  process.exitCode = 1;
}
