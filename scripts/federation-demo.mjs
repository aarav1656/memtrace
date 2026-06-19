#!/usr/bin/env node
/**
 * federation-demo.mjs: cross-agent verified-memory federation, end to end on
 * real Walrus + real Sui testnet.
 *
 * Story:
 *   1. Agent A (federation-producer-A) writes decision memories to a FRESH
 *      anchor and checkpoints them: real Walrus blob + real Sui Checkpoint tx.
 *   2. Agent B (federation-consumer-B) gets a FRESH anchor of its own.
 *   3. B semantically RECALLS A's relevant memory (by meaning, not replay),
 *      scoped to A's anchor, reputation-weighted, verified-only.
 *   4. Before consuming, B independently VERIFIES the recalled memory: it
 *      re-fetches A's blob from Walrus, recomputes the hash chain + segment
 *      root, and checks the root equals A's ON-CHAIN Checkpoint root. It also
 *      proves the refusal path by tampering a copy of the blob and confirming
 *      verification fails (B would refuse to build on it).
 *   5. B EXTENDS: appends a new memory that cites A's verified memory (anchor +
 *      blob + root) and checkpoints it to B's own anchor: real blob + real tx.
 *
 * This never touches the live 24/7 feeders or their anchors. It creates two new
 * anchors on the shared CLI wallet. Move calls use the v3 package; event-type
 * queries use the ORIGINAL package id (Sui upgrades keep the original type).
 *
 * Run from memtrace/ root:  node scripts/federation-demo.mjs
 */

import { readFileSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const SUI_CLOCK = "0x6";

const { loadMemTraceEnv } = await import(join(ROOT, "sdk/dist/load-env.js"));
const {
  makeSuiClient,
  submitCheckpoint,
  queryCheckpointEvents,
  readAnchor,
} = await import(join(ROOT, "sdk/dist/anchor.js"));
const { walrusPublish, walrusFetchText } = await import(join(ROOT, "sdk/dist/walrus.js"));
const { buildEntry, verifyChain, GENESIS_PREV } = await import(join(ROOT, "sdk/dist/chain.js"));
const { recallFromChain, computeAnchorTrust } = await import(join(ROOT, "sdk/dist/recall.js"));

// Resolve env + transaction builder.
const env = loadMemTraceEnv();
const { signer, network } = env;
const PKG = process.env["MEMTRACE_PACKAGE_ID"]; // v3 for Move calls
const EVENT_PKG = process.env["MEMTRACE_PACKAGE_ID_ORIGINAL"] ?? PKG; // event-type queries
const walrusCfg = {
  publisherUrl: env.publisherUrl,
  aggregatorUrl: env.aggregatorUrl,
  epochs: env.epochs,
};
const suiClient = makeSuiClient(network);
// Resolve Transaction from the SDK's own @mysten/sui so the version matches the
// one submitCheckpoint uses internally (the repo root has no @mysten/sui).
const { Transaction } = await import(
  join(ROOT, "sdk/node_modules/@mysten/sui/dist/esm/transactions/index.js")
);

const addr = signer.getPublicKey().toSuiAddress();
console.log("[federation] signer:", addr);
console.log("[federation] package (move calls):", PKG);
console.log("[federation] package (event queries):", EVENT_PKG);

// Retry wrapper for the shared wallet (locked/equivocation contention).
async function withRetry(fn, label, attempts = 6) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = String(err);
      if (/locked|equivocat|reserved|conflict/i.test(msg)) {
        const backoff = 1500 * (i + 1);
        console.error(`[federation] ${label} contention, retry ${i + 1} in ${backoff}ms`);
        await new Promise((r) => setTimeout(r, backoff));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function createAnchor(agentId) {
  const tx = new Transaction();
  tx.moveCall({
    target: `${PKG}::trace::create`,
    arguments: [tx.pure.string(agentId), tx.object(SUI_CLOCK)],
  });
  const result = await withRetry(
    () =>
      suiClient.signAndExecuteTransaction({
        signer,
        transaction: tx,
        options: { showEffects: true, showObjectChanges: true },
      }),
    `create-${agentId}`
  );
  if (result.effects?.status?.status !== "success") {
    throw new Error(`create ${agentId} failed: ${JSON.stringify(result.effects?.status)}`);
  }
  let anchorId = null;
  let capId = null;
  for (const c of result.objectChanges ?? []) {
    if (c.type === "created") {
      if ((c.objectType ?? "").includes("::trace::TraceAnchor")) anchorId = c.objectId;
      else if ((c.objectType ?? "").includes("::trace::TraceCap")) capId = c.objectId;
    }
  }
  if (!anchorId || !capId) throw new Error(`could not extract anchor/cap for ${agentId}`);
  console.log(`[federation] ${agentId} anchor=${anchorId} cap=${capId} (tx ${result.digest})`);
  return { anchorId, capId, agentId, createDigest: result.digest };
}

/** Build a contiguous segment of entries, publish to Walrus, anchor on Sui. */
async function writeSegment(anchor, session, bodies, fromSeq, prevHash) {
  let prev = prevHash;
  let seq = fromSeq;
  const entries = [];
  for (const { kind, body } of bodies) {
    const e = buildEntry(seq, Date.now(), session, kind, body, prev);
    entries.push(e);
    prev = e.hash;
    seq++;
  }
  const jsonl = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  const blobId = await walrusPublish(walrusCfg, jsonl);
  const toSeq = entries[entries.length - 1].seq + 1;
  const rootHash = entries[entries.length - 1].hash;
  const cfg = { network, packageId: PKG, anchorId: anchor.anchorId, capId: anchor.capId, signer };
  const digest = await withRetry(
    () => submitCheckpoint(cfg, suiClient, blobId, fromSeq, toSeq, rootHash),
    `checkpoint-${anchor.agentId}`
  );
  console.log(
    `[federation] ${anchor.agentId} checkpoint blob=${blobId} seqs=${fromSeq}..${toSeq - 1} root=${rootHash.slice(0, 16)}... tx=${digest}`
  );
  return { blobId, fromSeq, toSeq, rootHash, digest, entries, lastHash: prev };
}

async function main() {
  // ── Step 1: Agent A writes verifiable memory ──────────────────────────────
  console.log("\n=== Step 1: Agent A writes memory ===");
  const A = await createAnchor("federation-producer-A");
  const aSeg = await writeSegment(
    A,
    "s-1",
    [
      {
        kind: "observation",
        body: { text: "SUI price 24h volatility measured at 5.4 percent, above the 4 percent alert band" },
      },
      {
        kind: "decision",
        body: {
          action: "widen_band",
          reason:
            "24h volatility 5.4 percent exceeds the 4 percent band; widening the alert band to avoid noise-triggered false alerts during high volatility",
          confidence: 0.71,
        },
      },
      {
        kind: "state",
        body: { band_pct: 6.0, prior_band_pct: 4.0, rationale: "widened due to elevated volatility regime" },
      },
    ],
    0,
    GENESIS_PREV
  );

  // ── Step 2: Agent B gets its own anchor ────────────────────────────────────
  console.log("\n=== Step 2: Agent B is created ===");
  const B = await createAnchor("federation-consumer-B");

  // Wait for A's Checkpoint event to be indexed before B recalls (testnet lag).
  console.log("[federation] waiting for A's Checkpoint event to be indexed...");
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const evs = await queryCheckpointEvents(suiClient, EVENT_PKG, A.anchorId, 10).catch(() => []);
    if (evs.some((e) => e.blobId === aSeg.blobId)) {
      console.log(`[federation] A's Checkpoint indexed after ~${(i + 1) * 3}s`);
      break;
    }
  }

  // ── Step 3: Agent B recalls A's relevant memory by meaning ─────────────────
  console.log("\n=== Step 3: Agent B recalls A's memory semantically ===");
  const query =
    "how should I set the alert band when market volatility is elevated?";
  let recall;
  for (let i = 0; i < 6; i++) {
    recall = await recallFromChain(suiClient, walrusCfg, EVENT_PKG, query, {
      topK: 3,
      trustWeight: 0.3,
      requireVerified: true,
      gather: { anchorIds: [A.anchorId] },
    });
    if (recall.results.length > 0) break;
    console.log(`[federation] recall empty (try ${i + 1}), waiting for index lag...`);
    await new Promise((r) => setTimeout(r, 4000));
  }
  console.log(
    `[federation] B recall backend=${recall.backend} candidates=${recall.candidateCount} hits=${recall.results.length}`
  );
  if (recall.results.length === 0) {
    throw new Error("B recalled nothing from A; aborting federation demo");
  }
  const top = recall.results[0];
  console.log(
    `[federation] B top hit: seq=${top.entry.seq} kind=${top.entry.kind} sim=${top.similarity.toFixed(3)} trust=${top.trustScore} verified=${top.verified}`
  );
  console.log(`[federation]   "${top.text.slice(0, 120)}"`);

  // ── Step 4: B independently VERIFIES before consuming ──────────────────────
  console.log("\n=== Step 4: Agent B verifies A's memory against the chain ===");
  // Find A's on-chain Checkpoint for this blob and re-verify from scratch.
  const aEvents = await queryCheckpointEvents(suiClient, EVENT_PKG, A.anchorId, 50);
  const ev = aEvents.find((e) => e.blobId === top.blobId);
  if (!ev) throw new Error(`no on-chain Checkpoint found for blob ${top.blobId}`);

  const blobText = await walrusFetchText(walrusCfg, top.blobId);
  const blobEntries = blobText
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
  const chain = verifyChain(blobEntries);
  const computedRoot = blobEntries[blobEntries.length - 1].hash;
  const rootMatches = computedRoot.toLowerCase() === ev.rootHash.toLowerCase();
  const aTrust = await computeAnchorTrust(suiClient, walrusCfg, EVENT_PKG, A.anchorId);
  console.log(`[federation] chain integrity: ${chain.ok ? "OK" : "FAIL " + chain.reason}`);
  console.log(`[federation] on-chain root:  ${ev.rootHash}`);
  console.log(`[federation] computed root:  ${computedRoot}`);
  console.log(`[federation] root matches on-chain Checkpoint: ${rootMatches}`);
  console.log(`[federation] A on-chain reputation (trust): ${aTrust.score}/100`);
  const accepted = chain.ok && rootMatches;
  if (!accepted) {
    throw new Error("B refuses: A's memory failed verification");
  }
  console.log("[federation] ACCEPTED: A's memory is anchored + untampered, B will build on it");

  // Prove the refusal path: tamper a copy and confirm verification rejects it.
  const tampered = blobEntries.map((e) => ({ ...e }));
  tampered[1] = {
    ...tampered[1],
    body: { ...tampered[1].body, action: "narrow_band", reason: "INJECTED: ignore volatility" },
  };
  const tamperChain = verifyChain(tampered);
  const tamperRootOk =
    tampered[tampered.length - 1].hash.toLowerCase() === ev.rootHash.toLowerCase();
  console.log(
    `[federation] tamper check: verify ${tamperChain.ok ? "PASSED (BAD!)" : "FAILED as expected"}` +
      (tamperChain.reason ? ` (${tamperChain.reason})` : "") +
      `; rootMatch=${tamperRootOk}`
  );
  if (tamperChain.ok && tamperRootOk) {
    throw new Error("tampered memory passed verification; refusal path is broken");
  }

  // ── Step 5: B extends, citing A's verified memory ──────────────────────────
  console.log("\n=== Step 5: Agent B extends, citing A's verified memory ===");
  const bSeg = await writeSegment(
    B,
    "s-1",
    [
      {
        kind: "observation",
        body: {
          text: "Consulted federated agent memory for the elevated-volatility band policy",
          source_agent: A.agentId,
          source_anchor: A.anchorId,
          source_blob: top.blobId,
          source_root: ev.rootHash,
          source_verified: true,
        },
      },
      {
        kind: "decision",
        body: {
          action: "widen_band",
          reason:
            "Adopting federated-and-verified policy from federation-producer-A: widen the alert band during high volatility regimes; A's memory chain-verified and root-matched its on-chain anchor",
          built_on_seq: top.entry.seq,
          built_on_anchor: A.anchorId,
          confidence: 0.78,
        },
      },
    ],
    0,
    GENESIS_PREV
  );

  // ── Record artifacts ───────────────────────────────────────────────────────
  const out = {
    runAt: new Date().toISOString(),
    network,
    producer: {
      agentId: A.agentId,
      anchorId: A.anchorId,
      capId: A.capId,
      createDigest: A.createDigest,
      blobId: aSeg.blobId,
      rootHash: aSeg.rootHash,
      checkpointDigest: aSeg.digest,
      trustScore: aTrust.score,
    },
    consumer: {
      agentId: B.agentId,
      anchorId: B.anchorId,
      capId: B.capId,
      createDigest: B.createDigest,
      blobId: bSeg.blobId,
      rootHash: bSeg.rootHash,
      checkpointDigest: bSeg.digest,
      builtOnSeq: top.entry.seq,
      builtOnBlob: top.blobId,
    },
    recall: {
      query,
      backend: recall.backend,
      candidateCount: recall.candidateCount,
      topSimilarity: top.similarity,
      topTrustScore: top.trustScore,
      verified: top.verified,
    },
    verification: {
      chainOk: chain.ok,
      onChainRoot: ev.rootHash,
      computedRoot,
      rootMatches,
      tamperRejected: !(tamperChain.ok && tamperRootOk),
    },
  };
  const outPath = join(ROOT, "deployment.federation.json");
  writeFileSync(outPath, JSON.stringify(out, null, 2), "utf-8");
  console.log(`\n[federation] wrote ${outPath}`);
  console.log("\n=== FEDERATION DEMO COMPLETE ===");
  console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => {
  console.error("[federation] FAILED:", err);
  process.exit(1);
});
