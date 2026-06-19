"use client";

/**
 * CreatePage.tsx
 * The connect-wallet "judge owns a live trace" loop.
 *
 * A judge connects their Sui wallet (testnet), then:
 *   1. Register My Agent  -> trace::create (mints a TraceCap to them, shares a
 *      TraceAnchor) THEN registry::register (lists their anchor in the global
 *      AgentRegistry). The connected wallet becomes the agent owner / cap holder.
 *   2. Anchor a Checkpoint -> builds a small hash-chained trace segment in the
 *      browser, PUTs the JSONL to the Walrus publisher (real blob), then calls
 *      trace::checkpoint to anchor blob_id + 32-byte root hash on-chain.
 *   3. The page shows the judge THEIR registered agent + THEIR anchored checkpoint
 *      (anchor id, tx digests, Walrus blob link) — a trace they just created and own.
 *
 * Every signature is produced by the connected wallet via useSignAndExecuteTransaction.
 * No hardcoded key. No mock. Walrus + Sui calls hit real testnet endpoints.
 *
 * Move surfaces used (latest package 0xf181d06a…, lineage 0xe5f1c042 -> 0xb41d7db7 -> v3;
 * confirmed against move/sources):
 *   trace::create(agent_id: String, clock: &Clock)
 *   trace::checkpoint(anchor, cap, blob_id: String, from_seq: u64, to_seq: u64,
 *                     root_hash: vector<u8>, clock: &Clock)
 *   registry::register(registry, anchor: &TraceAnchor, cap: &TraceCap, clock: &Clock)
 */

import { useState, useCallback } from "react";
import {
  ConnectButton,
  useCurrentAccount,
  useSignAndExecuteTransaction,
  useSuiClient,
} from "@mysten/dapp-kit";
import { Transaction } from "@mysten/sui/transactions";
import { buildEntry } from "@memtrace/core";
import type { TraceEntry } from "@memtrace/core";
import {
  LATEST_PACKAGE_ID,
  REGISTRY_ID,
  SUI_CLOCK,
  WALRUS_PUBLISHER,
  WALRUS_EPOCHS,
  suiscanObjectUrl,
  suiscanTxUrl,
  walrusBlobUrl,
} from "../lib/constants";

// ─── types ──────────────────────────────────────────────────────────────────

interface MyAnchor {
  anchorId: string;
  capId: string;
  agentId: string;
  createDigest: string;
  registerDigest?: string;
}

interface MyCheckpoint {
  blobId: string;
  fromSeq: number;
  toSeq: number;
  rootHash: string; // hex
  checkpointDigest: string;
}

type Phase = "idle" | "registering" | "anchoring";

// ─── helpers ──────────────────────────────────────────────────────────────────

/** Publish a JSONL string to the Walrus testnet publisher, return blob id (base64url). */
async function walrusPublishText(text: string): Promise<string> {
  const url = `${WALRUS_PUBLISHER}/v1/blobs?epochs=${WALRUS_EPOCHS}`;
  const res = await fetch(url, {
    method: "PUT",
    body: text,
    headers: { "content-type": "application/octet-stream" },
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`[walrus] publisher HTTP ${res.status}: ${t}`);
  }
  const json = (await res.json()) as {
    newlyCreated?: { blobObject?: { blobId?: string } };
    alreadyCertified?: { blobId?: string };
  };
  const blobId =
    json.newlyCreated?.blobObject?.blobId ?? json.alreadyCertified?.blobId;
  if (!blobId) {
    throw new Error(`[walrus] no blobId in publisher response: ${JSON.stringify(json)}`);
  }
  return blobId;
}

/** hex string -> number[] for tx.pure.vector("u8", …). */
function hexToBytes(hex: string): number[] {
  const clean = hex.replace(/^0x/, "");
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 2) {
    out.push(parseInt(clean.slice(i, i + 2), 16));
  }
  return out;
}

/** Find the created TraceAnchor (shared) + TraceCap (owned) ids from tx objectChanges. */
function extractCreatedIds(objectChanges: unknown[]): { anchorId: string; capId: string } {
  let anchorId = "";
  let capId = "";
  for (const ch of objectChanges as Array<{
    type?: string;
    objectType?: string;
    objectId?: string;
  }>) {
    if (ch.type !== "created" || !ch.objectType || !ch.objectId) continue;
    if (ch.objectType.endsWith("::trace::TraceAnchor")) anchorId = ch.objectId;
    else if (ch.objectType.endsWith("::trace::TraceCap")) capId = ch.objectId;
  }
  if (!anchorId || !capId) {
    throw new Error(
      `[register] could not find TraceAnchor/TraceCap in objectChanges (anchor=${anchorId}, cap=${capId})`
    );
  }
  return { anchorId, capId };
}

// ─── component ──────────────────────────────────────────────────────────────

export default function CreatePage() {
  const account = useCurrentAccount();
  const client = useSuiClient();
  const { mutateAsync: signAndExecute } = useSignAndExecuteTransaction();

  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [agentName, setAgentName] = useState("judge-agent");
  const [anchor, setAnchor] = useState<MyAnchor | null>(null);
  const [checkpoint, setCheckpoint] = useState<MyCheckpoint | null>(null);

  const busy = phase !== "idle";

  // ── Register My Agent: create anchor (mint cap) then register in the registry ──
  const handleRegister = useCallback(async () => {
    if (!account) return;
    setError(null);
    setPhase("registering");
    try {
      const agentId = agentName.trim() || "judge-agent";

      // tx1: trace::create -> shares a TraceAnchor + transfers a TraceCap to the sender.
      const createTx = new Transaction();
      createTx.moveCall({
        target: `${LATEST_PACKAGE_ID}::trace::create`,
        arguments: [createTx.pure.string(agentId), createTx.object(SUI_CLOCK)],
      });
      const createRes = await signAndExecute({ transaction: createTx });

      // We need the created object ids; the wallet result may omit objectChanges,
      // so re-fetch the tx block with the right options.
      const createFull = await client.waitForTransaction({
        digest: createRes.digest,
        options: { showObjectChanges: true, showEffects: true },
      });
      if (createFull.effects?.status?.status !== "success") {
        throw new Error(`[register] create failed: ${JSON.stringify(createFull.effects?.status)}`);
      }
      const { anchorId, capId } = extractCreatedIds(createFull.objectChanges ?? []);

      // tx2: registry::register(registry, &anchor, &cap, clock) — opt-in discovery.
      const regTx = new Transaction();
      regTx.moveCall({
        target: `${LATEST_PACKAGE_ID}::registry::register`,
        arguments: [
          regTx.object(REGISTRY_ID),
          regTx.object(anchorId),
          regTx.object(capId),
          regTx.object(SUI_CLOCK),
        ],
      });
      const regRes = await signAndExecute({ transaction: regTx });
      const regFull = await client.waitForTransaction({
        digest: regRes.digest,
        options: { showEffects: true },
      });
      if (regFull.effects?.status?.status !== "success") {
        throw new Error(`[register] register failed: ${JSON.stringify(regFull.effects?.status)}`);
      }

      setAnchor({
        anchorId,
        capId,
        agentId,
        createDigest: createRes.digest,
        registerDigest: regRes.digest,
      });
      setCheckpoint(null);
    } catch (err) {
      console.error("[CreatePage] register failed:", err);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPhase("idle");
    }
  }, [account, agentName, client, signAndExecute]);

  // ── Anchor a Checkpoint: publish a trace segment to Walrus, then checkpoint on-chain ──
  const handleAnchor = useCallback(async () => {
    if (!account || !anchor) return;
    setError(null);
    setPhase("anchoring");
    try {
      // Build a small hash-chained segment (the judge's own decision log).
      const now = Date.now();
      const session = `judge-${now}`;
      const e0: TraceEntry = buildEntry(0, now, session, "observation",
        { note: "judge connected wallet", owner: account.address }, "");
      const e1: TraceEntry = buildEntry(1, now + 1, session, "decision",
        { note: "anchor my trace on Sui + Walrus", agent: anchor.agentId }, e0.hash);
      const e2: TraceEntry = buildEntry(2, now + 2, session, "action",
        { note: "publish segment + checkpoint", anchor: anchor.anchorId }, e1.hash);
      const entries = [e0, e1, e2];

      // Canonical JSONL (one entry per line). This is the blob the judge owns.
      const jsonl = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";

      // Real Walrus publish via the connected user's browser.
      const blobId = await walrusPublishText(jsonl);

      // Monotonic checkpoint: from_seq=0, to_seq=entries.length, root = last entry hash.
      const fromSeq = 0;
      const toSeq = entries.length;
      const rootHashHex = entries[entries.length - 1].hash; // 32-byte blake2b-256 hex
      const rootBytes = hexToBytes(rootHashHex);
      if (rootBytes.length !== 32) {
        throw new Error(`[anchor] root hash must be 32 bytes, got ${rootBytes.length}`);
      }

      const ckTx = new Transaction();
      ckTx.moveCall({
        target: `${LATEST_PACKAGE_ID}::trace::checkpoint`,
        arguments: [
          ckTx.object(anchor.anchorId),
          ckTx.object(anchor.capId),
          ckTx.pure.string(blobId),
          ckTx.pure.u64(fromSeq),
          ckTx.pure.u64(toSeq),
          ckTx.pure.vector("u8", rootBytes),
          ckTx.object(SUI_CLOCK),
        ],
      });
      const ckRes = await signAndExecute({ transaction: ckTx });
      const ckFull = await client.waitForTransaction({
        digest: ckRes.digest,
        options: { showEffects: true },
      });
      if (ckFull.effects?.status?.status !== "success") {
        throw new Error(`[anchor] checkpoint failed: ${JSON.stringify(ckFull.effects?.status)}`);
      }

      setCheckpoint({
        blobId,
        fromSeq,
        toSeq,
        rootHash: rootHashHex,
        checkpointDigest: ckRes.digest,
      });
    } catch (err) {
      console.error("[CreatePage] anchor checkpoint failed:", err);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPhase("idle");
    }
  }, [account, anchor, client, signAndExecute]);

  return (
    <div className="min-h-screen">
      <nav className="border-b border-white/[0.05] bg-bg/80 backdrop-blur-sm sticky top-0 z-10">
        <div className="max-w-4xl mx-auto px-5 py-4 flex items-center justify-between">
          <a href="/" className="font-mono text-sm text-fg/70 hover:text-fg transition">
            ← MemTrace
          </a>
          <div className="flex items-center gap-4">
            <a href="/agents" className="font-mono text-xs text-fg/50 hover:text-fg transition">
              all agents
            </a>
            <ConnectButton />
          </div>
        </div>
      </nav>

      <main className="max-w-4xl mx-auto px-5 py-10">
        <h1 className="text-3xl font-bold tracking-tight">Own a live trace</h1>
        <p className="mt-2 text-fg/60 max-w-2xl">
          Connect your Sui testnet wallet, register your own agent, and anchor a checkpoint.
          You publish a hash-chained trace segment to Walrus and commit its blob id + root hash
          on Sui — an agent-memory trace you created and control, not a demo you watch.
        </p>

        {!account && (
          <div className="mt-8 rounded-xl border border-white/[0.08] bg-white/[0.02] p-6">
            <p className="text-fg/70 mb-4">Connect a wallet to begin.</p>
            <ConnectButton />
          </div>
        )}

        {account && (
          <div className="mt-8 space-y-6">
            <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-5">
              <div className="font-mono text-xs text-fg/40">connected</div>
              <div className="font-mono text-sm break-all text-fg/80">{account.address}</div>
            </div>

            {/* Step 1: Register */}
            <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-5">
              <div className="flex items-center justify-between gap-4 flex-wrap">
                <div>
                  <div className="font-semibold">1. Register My Agent</div>
                  <div className="text-sm text-fg/50">
                    Mints a TraceCap to you and lists your anchor in the on-chain AgentRegistry.
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    value={agentName}
                    onChange={(e) => setAgentName(e.target.value)}
                    disabled={busy}
                    className="bg-black/30 border border-white/10 rounded-lg px-3 py-2 font-mono text-sm w-40 outline-none focus:border-white/30"
                    placeholder="agent id"
                  />
                  <button
                    onClick={handleRegister}
                    disabled={busy}
                    className="bg-blue-500 hover:bg-blue-400 disabled:opacity-40 text-white font-medium rounded-lg px-4 py-2 transition"
                  >
                    {phase === "registering" ? "Registering…" : "Register My Agent"}
                  </button>
                </div>
              </div>

              {anchor && (
                <div className="mt-4 border-t border-white/[0.06] pt-4 space-y-1 font-mono text-xs">
                  <div className="text-emerald-400">✓ registered as “{anchor.agentId}”</div>
                  <KV label="anchor" value={anchor.anchorId} href={suiscanObjectUrl(anchor.anchorId)} />
                  <KV label="cap" value={anchor.capId} href={suiscanObjectUrl(anchor.capId)} />
                  <KV label="create tx" value={anchor.createDigest} href={suiscanTxUrl(anchor.createDigest)} />
                  {anchor.registerDigest && (
                    <KV label="register tx" value={anchor.registerDigest} href={suiscanTxUrl(anchor.registerDigest)} />
                  )}
                </div>
              )}
            </div>

            {/* Step 2: Anchor a Checkpoint */}
            <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-5">
              <div className="flex items-center justify-between gap-4 flex-wrap">
                <div>
                  <div className="font-semibold">2. Anchor a Checkpoint</div>
                  <div className="text-sm text-fg/50">
                    Publishes a trace segment to Walrus, then anchors its blob id + root hash on Sui.
                  </div>
                </div>
                <button
                  onClick={handleAnchor}
                  disabled={busy || !anchor}
                  className="bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-white font-medium rounded-lg px-4 py-2 transition"
                >
                  {phase === "anchoring" ? "Anchoring…" : "Anchor a Checkpoint"}
                </button>
              </div>
              {!anchor && (
                <div className="mt-3 text-xs text-fg/40">Register first to mint your cap.</div>
              )}

              {checkpoint && (
                <div className="mt-4 border-t border-white/[0.06] pt-4 space-y-1 font-mono text-xs">
                  <div className="text-emerald-400">
                    ✓ checkpoint anchored (seq {checkpoint.fromSeq}→{checkpoint.toSeq})
                  </div>
                  <KV label="checkpoint tx" value={checkpoint.checkpointDigest} href={suiscanTxUrl(checkpoint.checkpointDigest)} />
                  <KV label="walrus blob" value={checkpoint.blobId} href={walrusBlobUrl(checkpoint.blobId)} />
                  <div className="text-fg/50">
                    <span className="text-fg/30">root hash</span> {checkpoint.rootHash}
                  </div>
                </div>
              )}
            </div>

            {/* Step 3: Your trace */}
            {anchor && checkpoint && (
              <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/[0.04] p-5">
                <div className="font-semibold mb-2">Your live trace</div>
                <p className="text-sm text-fg/60 mb-3">
                  You own this trace: your wallet holds the cap, your blob is on Walrus, your
                  checkpoint is anchored on Sui. Open it in the replay timeline or verify it on the
                  agents leaderboard.
                </p>
                <div className="flex gap-3 flex-wrap text-sm">
                  <a
                    href={`/?anchor=${anchor.anchorId}`}
                    className="underline text-blue-400 hover:text-blue-300"
                  >
                    replay timeline →
                  </a>
                  <a
                    href={walrusBlobUrl(checkpoint.blobId)}
                    target="_blank"
                    rel="noreferrer"
                    className="underline text-blue-400 hover:text-blue-300"
                  >
                    fetch blob on Walrus →
                  </a>
                  <a
                    href={suiscanObjectUrl(anchor.anchorId)}
                    target="_blank"
                    rel="noreferrer"
                    className="underline text-blue-400 hover:text-blue-300"
                  >
                    anchor on Suiscan →
                  </a>
                </div>
              </div>
            )}

            {error && (
              <div className="rounded-xl border border-red-500/30 bg-red-500/[0.06] p-4 text-sm text-red-300 font-mono break-all">
                {error}
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}

function KV({ label, value, href }: { label: string; value: string; href: string }) {
  return (
    <div className="text-fg/60">
      <span className="text-fg/30">{label}</span>{" "}
      <a href={href} target="_blank" rel="noreferrer" className="text-blue-400 hover:text-blue-300 break-all">
        {value}
      </a>
    </div>
  );
}
