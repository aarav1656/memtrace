#!/usr/bin/env node
/**
 * e2e-roundtrip-appender.js: Subprocess that appends 100 entries,
 * checkpoints to live testnet, writes a meta file, then keeps running
 * (waiting to be SIGKILL'd by the parent script).
 *
 * Called by e2e-roundtrip.js with the meta file path as first argument.
 */
import { writeFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SDK_DIST = join(__dirname, "../sdk/dist/index.js");

const { MemTrace } = await import(SDK_DIST);
const { loadMemTraceEnv } = await import(join(__dirname, "../sdk/dist/load-env.js"));

const META_FILE = process.argv[2];
if (!META_FILE) {
  console.error("[appender] missing meta file path argument");
  process.exit(1);
}

console.log("[appender] Loading environment...");
const env = loadMemTraceEnv();
console.log(`[appender] Package: ${env.packageId}`);
console.log(`[appender] Anchor: ${env.anchorId}`);

const trace = await MemTrace.open({
  suiNetwork: env.network,
  anchorId: env.anchorId,
  capId: env.capId,
  signer: env.signer,
  walrus: {
    publisherUrl: env.publisherUrl,
    aggregatorUrl: env.aggregatorUrl,
    epochs: env.epochs,
  },
  packageId: env.packageId,
  startSession: true,
  intervalMs: 600_000, // don't auto-checkpoint during e2e
  maxBufferSize: 1000,
  spillPath: join(__dirname, ".e2e-spill.jsonl"),
});

console.log("[appender] Appending 100 entries...");
for (let i = 0; i < 100; i++) {
  const kind = i % 6 === 0 ? "decision"
    : i % 6 === 1 ? "observation"
    : i % 6 === 2 ? "action"
    : i % 6 === 3 ? "error"
    : i % 6 === 4 ? "state"
    : "handoff";

  trace.append({
    kind,
    body: {
      index: i,
      message: `e2e test entry ${i}`,
      timestamp: Date.now(),
      // State entries carry the resume snapshot
      ...(kind === "state" ? { open_position: "BTC", qty: 0.1, e2e_run: true } : {}),
    },
  });
}
console.log("[appender] 100 entries appended. Checkpointing to testnet...");

const result = await trace.checkpoint();
if (!result) {
  console.error("[appender] checkpoint returned null (buffer was empty?)");
  process.exit(1);
}

console.log(`[appender] Checkpoint successful!`);
console.log(`  blobId: ${result.blobId}`);
console.log(`  digest: ${result.digest}`);

// Wait for indexer to catch up, then read anchor state
// (Sui testnet indexer lag - KNOWN-RPC-ISSUES.md #1)
console.log("  Waiting 5s for indexer lag before reading anchor...");
await new Promise((r) => setTimeout(r, 5000));

const anchorState = await trace.anchorState();
console.log(`  anchor.entryCount: ${anchorState.entryCount}`);
console.log(`  anchor.rootHash: ${anchorState.rootHash}`);
console.log(`  anchor.latestBlobId: ${anchorState.latestBlobId}`);
console.log(`  anchor.sessionCount: ${anchorState.sessionCount}`);

// Read entryCount and rootHash from the anchor - with retry if indexer lag
let retryAnchor = anchorState;
for (let attempt = 0; attempt < 10; attempt++) {
  if (retryAnchor.latestBlobId === result.blobId) break;
  console.log(`  Retrying anchor read (attempt ${attempt + 1}/10)...`);
  await new Promise((r) => setTimeout(r, 2000));
  retryAnchor = await trace.anchorState();
}

// Write meta file for the parent to read
const meta = {
  blobId: result.blobId,
  digest: result.digest,
  anchorId: env.anchorId,
  network: env.network,
  aggregatorUrl: env.aggregatorUrl,
  publisherUrl: env.publisherUrl,
  epochs: env.epochs,
  entryCount: retryAnchor.entryCount,
  rootHash: retryAnchor.rootHash,
  latestBlobId: retryAnchor.latestBlobId,
};

writeFileSync(META_FILE, JSON.stringify(meta, null, 2), "utf-8");
console.log(`[appender] Wrote meta to ${META_FILE}`);
console.log("[appender] Waiting to be SIGKILL'd by parent (simulating crash)...");

// Keep running - parent will SIGKILL us
await new Promise(() => {});
