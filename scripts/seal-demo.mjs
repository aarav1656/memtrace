#!/usr/bin/env node
/**
 * seal-demo.mjs: end-to-end Seal-encrypted checkpoint demo.
 *
 * 1. Create a FRESH demo TraceAnchor (NOT a live feeder anchor).
 * 2. Seal-encrypt a small JSONL segment, publish the ciphertext to Walrus,
 *    anchor it with root_hash = blake2b-256(ciphertext blob bytes).
 * 3. Verify over the CIPHERTEXT (no decryption) and assert PASS.
 *
 * Run from memtrace/ root:  node scripts/seal-demo.mjs
 *
 * Uses the same shared CLI wallet that the feeders use, so all txs are wrapped
 * with retry-on-lock/equivocation. Never touches the feeder anchors.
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
  GENESIS_PREV,
  blake2b256HexFromBytes,
  createSealClient,
  sealEncryptSegment,
  serializeEncryptedSegment,
  parseEncryptedSegmentBlob,
} = await import(join(ROOT, "sdk/dist/index.js"));
const { Transaction } = await import(
  join(ROOT, "node_modules/.pnpm/@mysten+sui@1.45.2_typescript@5.9.3/node_modules/@mysten/sui/dist/esm/transactions/index.js")
);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Retry a Sui tx-producing fn on shared-object lock / equivocation. */
async function withRetry(label, fn, attempts = 6) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const m = String(err).toLowerCase();
      const retryable =
        m.includes("locked") ||
        m.includes("equivocat") ||
        m.includes("not available") ||
        m.includes("reserved") ||
        m.includes("conflict");
      if (!retryable) throw err;
      const backoff = 2500 + i * 2000;
      console.log(`[seal-demo] ${label} retryable error (attempt ${i + 1}/${attempts}); waiting ${backoff}ms`);
      await sleep(backoff);
    }
  }
  throw lastErr;
}

const env = loadMemTraceEnv();
const { signer, packageId, network } = env;
const suiClient = makeSuiClient(network);
const addr = signer.getPublicKey().toSuiAddress();

console.log("[seal-demo] signer:", addr);
console.log("[seal-demo] package:", packageId);
console.log("[seal-demo] network:", network);

const sealPackageId = process.env["SEAL_POLICY_PACKAGE_ID"];
const policyObjectId = process.env["SEAL_POLICY_OBJECT_ID"];
if (!sealPackageId || !policyObjectId) {
  throw new Error("[seal-demo] SEAL_POLICY_PACKAGE_ID and SEAL_POLICY_OBJECT_ID must be set in .env");
}

// ---- 1. Create a fresh demo anchor ----
console.log("[seal-demo] creating fresh demo TraceAnchor (seal-demo)...");
const createRes = await withRetry("create", () => {
  const tx = new Transaction();
  tx.moveCall({
    target: `${packageId}::trace::create`,
    arguments: [tx.pure.string("seal-demo"), tx.object(SUI_CLOCK)],
  });
  return suiClient.signAndExecuteTransaction({
    signer,
    transaction: tx,
    options: { showEffects: true, showObjectChanges: true },
  });
});
if (createRes.effects?.status?.status !== "success") {
  throw new Error(`create failed: ${JSON.stringify(createRes.effects?.status)}`);
}
let anchorId = null;
let capId = null;
for (const c of createRes.objectChanges ?? []) {
  if (c.type === "created" && c.objectType?.endsWith("::trace::TraceAnchor")) anchorId = c.objectId;
  if (c.type === "created" && c.objectType?.endsWith("::trace::TraceCap")) capId = c.objectId;
}
console.log(`[seal-demo] create tx: ${createRes.digest}`);
console.log(`[seal-demo] anchor: ${anchorId}`);
console.log(`[seal-demo] cap:    ${capId}`);
if (!anchorId || !capId) throw new Error("could not extract anchor/cap from objectChanges");

// ---- 2. Build a small hash-chained segment, Seal-encrypt, publish, anchor ----
const session = "seal-demo-s0";
const bodies = [
  { kind: "decision", agent: "seal-demo", action: "open-position", note: "confidential strategy" },
  { kind: "observation", ticker: "BTC/USD", price: 64210, source: "coingecko" },
  { kind: "decision", agent: "seal-demo", action: "size", risk: "private" },
];
const entries = [];
let lastHash = GENESIS_PREV;
let seq = 0;
for (const b of bodies) {
  const { kind, ...body } = b;
  const e = buildEntry(seq, Date.now(), session, kind, body, lastHash);
  entries.push(e);
  lastHash = e.hash;
  seq++;
}
const fromSeq = entries[0].seq;
const toSeq = entries[entries.length - 1].seq + 1;
const plaintextJsonl = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";

console.log(`[seal-demo] Seal-encrypting ${entries.length}-entry segment...`);
const sealCfg = {
  packageId: sealPackageId,
  policyObjectId,
  threshold: Number(process.env["SEAL_THRESHOLD"] ?? "1"),
  network,
};
const sealClient = createSealClient(sealCfg);
const seg = await sealEncryptSegment(sealClient, sealCfg, plaintextJsonl, fromSeq);
const blobText = serializeEncryptedSegment(seg);
const rootHash = blake2b256HexFromBytes(new TextEncoder().encode(blobText));
console.log(`[seal-demo] ciphertext: ${seg.ciphertext.length} bytes; root(ciphertext)=${rootHash}`);

const walrusCfg = {
  publisherUrl: process.env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space",
  aggregatorUrl: process.env["WALRUS_AGGREGATOR"] ?? "https://aggregator.walrus-testnet.walrus.space",
  epochs: Number(process.env["WALRUS_EPOCHS"] ?? "15"),
};
console.log("[seal-demo] publishing ciphertext to Walrus...");
const blobId = await walrusPublish(walrusCfg, blobText);
console.log(`[seal-demo] Walrus blob: ${blobId}`);

console.log("[seal-demo] anchoring ciphertext root on Sui...");
const digest = await withRetry("checkpoint", () =>
  submitCheckpoint(
    { network, packageId, anchorId, capId, signer },
    suiClient,
    blobId,
    fromSeq,
    toSeq,
    rootHash
  )
);
console.log(`[seal-demo] checkpoint tx: ${digest}`);

// ---- 3. Verify over ciphertext WITHOUT decrypting ----
// Walrus testnet aggregators lag behind the publisher; poll until the blob is
// retrievable before verifying.
console.log("[seal-demo] verifying over CIPHERTEXT (no decryption)...");
const anchor = await readAnchor(suiClient, anchorId);
let fetched;
for (let i = 0; i < 12; i++) {
  try {
    fetched = await walrusFetchText(walrusCfg, anchor.latestBlobId);
    break;
  } catch (err) {
    console.log(`[seal-demo] aggregator not ready yet (attempt ${i + 1}/12), waiting 5s...`);
    await sleep(5000);
  }
}
if (!fetched) throw new Error("[seal-demo] blob never became retrievable from aggregator");
const parsed = parseEncryptedSegmentBlob(fetched);
if (!parsed) throw new Error("[seal-demo] fetched blob is not an encrypted segment");
const recomputed = blake2b256HexFromBytes(new TextEncoder().encode(fetched));
const ok = recomputed === anchor.rootHash;
console.log(`[seal-demo] on-chain root:   ${anchor.rootHash}`);
console.log(`[seal-demo] recomputed root: ${recomputed}`);
console.log(`[seal-demo] ciphertext bytes: ${parsed.ciphertext.length}`);
console.log(`[seal-demo] VERIFY-OVER-CIPHERTEXT: ${ok ? "OK" : "FAIL"}`);

if (!ok) {
  console.error("[seal-demo] FAIL: ciphertext root does not match on-chain root");
  process.exit(1);
}
console.log(JSON.stringify({
  ok: true,
  demoAnchor: anchorId,
  demoCap: capId,
  createTx: createRes.digest,
  sealBlobId: blobId,
  checkpointTx: digest,
  ciphertextBytes: parsed.ciphertext.length,
  rootHash: anchor.rootHash,
  decrypted: false,
}, null, 2));
