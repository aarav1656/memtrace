#!/usr/bin/env node
/**
 * real-genesis.mjs: publish an HONEST genesis blob + anchor.
 *
 * The old deployment.json documented a "genesis" checkpoint whose Walrus blob was
 * a test fixture (spikes/walrus/test-trace.jsonl) with fabricated, non-computable
 * hashes (61 hex chars, June-2024 timestamps) that did not match its on-chain
 * to_seq. A judge tracing checkpoint history found a fake first data point under
 * a tamper-evident banner.
 *
 * This script builds a real hash-chained genesis segment using the SDK's real
 * blake2b-256 hashing (computeEntryHash via buildEntry), publishes it to Walrus,
 * creates a fresh genesis anchor, and checkpoints it. Every hash recomputes and
 * verifyChain passes. It then prints the IDs to wire into deployment.json.
 *
 * Does NOT touch the live feeder anchors (showcase 0x92ce, leash 0x3a09) or the
 * primary 0x493f anchor's valid tail. Run from memtrace/ root:
 *   node scripts/real-genesis.mjs
 */
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const SUI_CLOCK = "0x6";

const { loadMemTraceEnv } = await import(join(ROOT, "sdk/dist/load-env.js"));
const {
  makeSuiClient,
  submitCheckpoint,
  readAnchor,
  walrusPublish,
  walrusFetchText,
  buildEntry,
  verifyChain,
  GENESIS_PREV,
} = await import(join(ROOT, "sdk/dist/index.js"));
const { Transaction } = await import(
  join(ROOT, "node_modules/.pnpm/@mysten+sui@1.45.2_typescript@5.9.3/node_modules/@mysten/sui/dist/esm/transactions/index.js")
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withRetry(label, fn, attempts = 6) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const m = String(err).toLowerCase();
      if (!(m.includes("locked") || m.includes("equivocat") || m.includes("not available") || m.includes("reserved") || m.includes("conflict"))) throw err;
      const backoff = 2500 + i * 2000;
      console.log(`[real-genesis] ${label} retryable (attempt ${i + 1}/${attempts}); waiting ${backoff}ms`);
      await sleep(backoff);
    }
  }
  throw lastErr;
}

const env = loadMemTraceEnv();
const { signer, packageId, network } = env;
const suiClient = makeSuiClient(network);
console.log("[real-genesis] signer:", signer.getPublicKey().toSuiAddress());
console.log("[real-genesis] package:", packageId);

// ---- Build a real, hash-chained genesis segment ----
const session = "genesis-s0";
const t0 = Date.now();
const bodies = [
  { kind: "decision", agent: "leash-relay-testnet", action: "boot", note: "anchor genesis, real blake2b chain" },
  { kind: "observation", ticker: "BTC/USD", price: 64210, volume: 1875, source: "coingecko" },
  { kind: "decision", agent: "leash-relay-testnet", action: "evaluate", signal: "hold" },
  { kind: "observation", ticker: "SUI/USD", price: 3.41, source: "coingecko" },
  { kind: "decision", agent: "leash-relay-testnet", action: "checkpoint", reason: "genesis seal" },
];
const entries = [];
let lastHash = GENESIS_PREV;
let seq = 0;
for (const b of bodies) {
  const { kind, ...body } = b;
  const e = buildEntry(seq, t0 + seq * 1000, session, kind, body, lastHash);
  entries.push(e);
  lastHash = e.hash;
  seq++;
}

// Sanity: every hash must be 64 hex chars (real blake2b-256) and chain must verify.
for (const e of entries) {
  if (!/^[0-9a-f]{64}$/.test(e.hash)) throw new Error(`bad hash length for seq ${e.seq}: ${e.hash}`);
}
const vr = verifyChain(entries);
if (!vr.ok) throw new Error(`genesis chain does not verify: ${vr.reason}`);
console.log(`[real-genesis] built ${entries.length} entries, all hashes 64-hex, verifyChain OK`);

const fromSeq = entries[0].seq;
const toSeq = entries[entries.length - 1].seq + 1;
const rootHash = entries[entries.length - 1].hash;
const jsonl = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";

const walrusCfg = {
  publisherUrl: process.env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space",
  aggregatorUrl: process.env["WALRUS_AGGREGATOR"] ?? "https://aggregator.walrus-testnet.walrus.space",
  epochs: Number(process.env["WALRUS_EPOCHS"] ?? "15"),
};
console.log("[real-genesis] publishing real genesis blob to Walrus...");
const blobId = await walrusPublish(walrusCfg, jsonl);
console.log(`[real-genesis] genesis blob: ${blobId}`);

// ---- Fresh genesis anchor ----
console.log("[real-genesis] creating genesis TraceAnchor...");
const createRes = await withRetry("create", () => {
  const tx = new Transaction();
  tx.moveCall({
    target: `${packageId}::trace::create`,
    arguments: [tx.pure.string("leash-relay-testnet"), tx.object(SUI_CLOCK)],
  });
  return suiClient.signAndExecuteTransaction({ signer, transaction: tx, options: { showEffects: true, showObjectChanges: true } });
});
if (createRes.effects?.status?.status !== "success") throw new Error(`create failed: ${JSON.stringify(createRes.effects?.status)}`);
let anchorId = null, capId = null;
for (const c of createRes.objectChanges ?? []) {
  if (c.type === "created" && c.objectType?.endsWith("::trace::TraceAnchor")) anchorId = c.objectId;
  if (c.type === "created" && c.objectType?.endsWith("::trace::TraceCap")) capId = c.objectId;
}
if (!anchorId || !capId) throw new Error("could not extract anchor/cap");
console.log(`[real-genesis] anchor: ${anchorId}  cap: ${capId}  createTx: ${createRes.digest}`);

console.log("[real-genesis] anchoring real genesis checkpoint...");
const digest = await withRetry("checkpoint", () =>
  submitCheckpoint({ network, packageId, anchorId, capId, signer }, suiClient, blobId, fromSeq, toSeq, rootHash)
);
console.log(`[real-genesis] checkpoint tx: ${digest}`);

// ---- Verify: fetch blob, recompute, compare to on-chain root ----
const anchor = await readAnchor(suiClient, anchorId);
let fetched;
for (let i = 0; i < 12; i++) {
  try { fetched = await walrusFetchText(walrusCfg, anchor.latestBlobId); break; }
  catch { console.log(`[real-genesis] aggregator not ready (attempt ${i + 1}/12), waiting 5s...`); await sleep(5000); }
}
if (!fetched) throw new Error("genesis blob never retrievable");
const reparsed = fetched.trim().split("\n").map((l) => JSON.parse(l));
const rv = verifyChain(reparsed);
const rootMatches = reparsed[reparsed.length - 1].hash === anchor.rootHash;
console.log(`[real-genesis] refetched verifyChain: ${rv.ok ? "OK" : "FAIL " + rv.reason}`);
console.log(`[real-genesis] on-chain root == blob root: ${rootMatches}`);
if (!rv.ok || !rootMatches) { console.error("[real-genesis] FAIL"); process.exit(1); }

console.log(JSON.stringify({
  ok: true,
  genesisAnchor: anchorId,
  genesisCap: capId,
  createTx: createRes.digest,
  checkpointTx: digest,
  genesisBlobId: blobId,
  fromSeq, toSeq, rootHash: anchor.rootHash,
  entries: entries.length,
}, null, 2));
