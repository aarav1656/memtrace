#!/usr/bin/env node
/**
 * e2e:tamper - Phase 2 gate script.
 *
 * 1. Resumes the latest trace from the on-chain anchor.
 * 2. Fetches the segment from Walrus.
 * 3. Mutates one entry in the fetched segment (changes body of seq N).
 * 4. Runs verifyChain against the mutated entries.
 * 5. PASS if verify fails naming the correct seq.
 * 6. FAIL if verify passes (tamper not detected) or names the wrong seq.
 *
 * Exit 0 = tamper correctly detected, exit 1 = tamper not detected or other failure.
 */
import { readFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SDK_DIST = join(__dirname, "../sdk/dist/index.js");

const { MemTrace, verifyChain } = await import(SDK_DIST);
const { loadMemTraceEnv } = await import(join(__dirname, "../sdk/dist/load-env.js"));

console.log("[e2e:tamper] Loading environment...");
const env = loadMemTraceEnv();

console.log("[e2e:tamper] Resuming trace from anchor...");
const resumed = await MemTrace.resume({
  suiNetwork: env.network,
  anchorId: env.anchorId,
  walrus: {
    aggregatorUrl: env.aggregatorUrl,
    publisherUrl: env.publisherUrl,
    epochs: env.epochs,
  },
});

if (resumed.entries.length === 0) {
  console.error("[e2e:tamper] No entries in the latest segment. Run e2e:roundtrip first.");
  process.exit(1);
}

console.log(`[e2e:tamper] Fetched ${resumed.entries.length} entries from blob ${resumed.blobId}`);

// Verify the chain passes before tampering
const preTamperResult = verifyChain(resumed.entries);
if (!preTamperResult.ok) {
  console.error(`[e2e:tamper] FAIL: chain failed verification BEFORE tampering at seq ${preTamperResult.badSeq}: ${preTamperResult.reason}`);
  process.exit(1);
}
console.log("[e2e:tamper] Pre-tamper chain verification: PASS (chain is clean)");

// Choose a tamper target: middle of the chain
const tamperIdx = Math.floor(resumed.entries.length / 2);
const tamperSeq = resumed.entries[tamperIdx].seq;
const originalEntry = { ...resumed.entries[tamperIdx] };

console.log(`[e2e:tamper] Mutating entry seq=${tamperSeq} (index ${tamperIdx})...`);
console.log(`  Original body: ${JSON.stringify(originalEntry.body)}`);

// Deep copy and mutate
const mutatedEntries = resumed.entries.map((e) => ({ ...e, body: { ...e.body } }));
mutatedEntries[tamperIdx] = {
  ...mutatedEntries[tamperIdx],
  body: {
    ...mutatedEntries[tamperIdx].body,
    TAMPERED: true,
    tampered_value: "an_attacker_changed_this",
  },
};
// NOTE: we do NOT update the hash field - the hash remains the original
// but no longer matches the body, which is exactly what the chain verifier detects.

console.log(`  Tampered body: ${JSON.stringify(mutatedEntries[tamperIdx].body)}`);

// Verify the tampered chain - must fail naming tamperSeq (or tamperSeq+1 due to prev mismatch)
const postTamperResult = verifyChain(mutatedEntries);
if (postTamperResult.ok) {
  console.error("[e2e:tamper] FAIL: chain verification PASSED on tampered data - tamper was not detected!");
  process.exit(1);
}

console.log(`[e2e:tamper] Chain verification failed on tampered data: seq=${postTamperResult.badSeq}, reason=${postTamperResult.reason}`);

// The failing seq must be tamperSeq (hash mismatch at the mutated entry)
// or tamperSeq+1 if the verifier catches prev mismatch first
if (postTamperResult.badSeq !== tamperSeq && postTamperResult.badSeq !== tamperSeq + 1) {
  console.error(
    `[e2e:tamper] FAIL: expected failure at seq ${tamperSeq} or ${tamperSeq + 1}, but got seq ${postTamperResult.badSeq}`
  );
  process.exit(1);
}

console.log(`[e2e:tamper] PASS: tamper correctly detected at seq ${postTamperResult.badSeq}`);
console.log(`  Tampered entry seq: ${tamperSeq}`);
console.log(`  Detected at seq: ${postTamperResult.badSeq}`);
console.log(`  Reason: ${postTamperResult.reason}`);
process.exit(0);
