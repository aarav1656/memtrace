/**
 * recall.ts (web): browser-side semantic recall over verified MemTrace memory.
 *
 * Read-only: discovers anchors and Checkpoint events via public Sui RPC, fetches
 * segment blobs from the Walrus aggregator, chain-verifies each segment and
 * checks its root against the on-chain Checkpoint root, then ranks entries by
 * semantic similarity blended with the producing agent's on-chain reputation.
 *
 * The deterministic local embedding here is byte-for-byte equivalent to the
 * SDK's localEmbed (sdk/src/recall.ts): same fnv1a hashing, same unigram/bigram/
 * char-trigram features and weights, same L2 normalization. No keys, no network
 * embedding calls; it runs entirely in the browser so judges can search the live
 * trace data with zero setup.
 */

import type { TraceEntry } from "@memtrace/core";
import { verifyChain, computeReputation } from "@memtrace/core";
import {
  PACKAGE_ID,
  WALRUS_AGGREGATOR,
  SUI_RPC,
} from "./constants";

const DEFAULT_DIM = 256;

// ── Deterministic local embedding (mirrors sdk/src/recall.ts) ──────────────────

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function localEmbed(text: string, dim = DEFAULT_DIM): number[] {
  const vec = new Array<number>(dim).fill(0);
  const norm = text.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  if (!norm) return vec;
  const tokens = norm.split(" ").filter(Boolean);

  const bump = (feature: string, weight: number) => {
    const idx = fnv1a(feature) % dim;
    const sign = (fnv1a("s:" + feature) & 1) === 0 ? 1 : -1;
    vec[idx] += sign * weight;
  };

  for (const t of tokens) bump("w:" + t, 1);
  for (let i = 0; i + 1 < tokens.length; i++) bump("b:" + tokens[i] + "_" + tokens[i + 1], 0.8);
  for (const t of tokens) {
    if (t.length < 4) continue;
    const padded = "#" + t + "#";
    for (let i = 0; i + 3 <= padded.length; i++) bump("c:" + padded.slice(i, i + 3), 0.15);
  }

  let mag = 0;
  for (const v of vec) mag += v * v;
  mag = Math.sqrt(mag);
  if (mag > 0) for (let i = 0; i < dim; i++) vec[i] /= mag;
  return vec;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let dot = 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    ma += a[i] * a[i];
    mb += b[i] * b[i];
  }
  if (ma === 0 || mb === 0) return 0;
  return dot / (Math.sqrt(ma) * Math.sqrt(mb));
}

export function blendScore(similarity: number, trustFactor: number, trustWeight: number): number {
  const simUnit = Math.max(0, Math.min(1, similarity));
  const w = Math.max(0, Math.min(1, trustWeight));
  return (1 - w) * simUnit + w * trustFactor;
}

export function entryToText(entry: TraceEntry): string {
  const b = entry.body as Record<string, unknown>;
  const parts: string[] = [entry.kind];
  const pick = (k: string) => {
    const v = b[k];
    if (typeof v === "string" && v.trim()) parts.push(v.trim());
    else if (typeof v === "number" || typeof v === "boolean") parts.push(`${k}=${v}`);
  };
  for (const k of ["reason", "text", "summary", "decision", "action", "observation", "note", "message", "title", "label"]) {
    pick(k);
  }
  if (parts.length === 1) {
    parts.push(Object.entries(b).map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`).join(" "));
  }
  return parts.join(" ").slice(0, 2000);
}

// ── On-chain reads ─────────────────────────────────────────────────────────────

interface RawCheckpoint {
  anchorId: string;
  blobId: string;
  fromSeq: number;
  toSeq: number;
  rootHash: string;
  ts: number;
}

async function rpc(method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(SUI_RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`[recall] RPC HTTP ${res.status}`);
  const json = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (json.error) throw new Error(`[recall] RPC error: ${json.error.message}`);
  return json.result;
}

function bytesToHex(arr: unknown): string {
  if (!Array.isArray(arr)) return "";
  return (arr as number[]).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Query recent Checkpoint events (newest first), optionally filtered by anchor. */
async function queryCheckpoints(anchorId: string | null, limit: number): Promise<RawCheckpoint[]> {
  const result = (await rpc("suix_queryEvents", [
    { MoveEventType: `${PACKAGE_ID}::trace::Checkpoint` },
    null,
    limit,
    true, // descending: newest first (so recent anchors are reachable)
  ])) as { data?: Array<{ parsedJson?: Record<string, unknown> }> };
  const out: RawCheckpoint[] = [];
  for (const ev of result?.data ?? []) {
    const f = ev.parsedJson;
    if (!f) continue;
    const evAnchor = String(f["anchor_id"]);
    if (anchorId) {
      const a = evAnchor.replace(/^0x/, "").toLowerCase();
      const b = anchorId.replace(/^0x/, "").toLowerCase();
      if (a !== b) continue;
    }
    out.push({
      anchorId: evAnchor,
      blobId: String(f["blob_id"]),
      fromSeq: Number(f["from_seq"]),
      toSeq: Number(f["to_seq"]),
      rootHash: bytesToHex(f["root_hash"]),
      ts: Number(f["ts"]),
    });
  }
  return out;
}

interface AnchorInfo {
  agentId: string;
  entryCount: number;
  sessionCount: number;
  latestBlobId: string;
}

async function readAnchorInfo(anchorId: string): Promise<AnchorInfo | null> {
  try {
    const result = (await rpc("sui_getObject", [anchorId, { showContent: true }])) as {
      data?: { content?: { dataType: string; fields?: Record<string, unknown> } };
    };
    const content = result?.data?.content;
    if (!content || content.dataType !== "moveObject" || !content.fields) return null;
    const f = content.fields;
    return {
      agentId: String(f["agent_id"] ?? ""),
      entryCount: Number(f["entry_count"] ?? 0),
      sessionCount: Number(f["session_count"] ?? 0),
      latestBlobId: String(f["latest_blob_id"] ?? ""),
    };
  } catch (err) {
    console.error("[recall] readAnchorInfo failed:", err);
    return null;
  }
}

async function fetchBlobText(blobId: string): Promise<string | null> {
  try {
    const res = await fetch(`${WALRUS_AGGREGATOR}/v1/blobs/${blobId}`);
    if (!res.ok) return null;
    return await res.text();
  } catch (err) {
    console.error(`[recall] blob ${blobId} fetch failed:`, err);
    return null;
  }
}

function parseJsonl(text: string): TraceEntry[] {
  const out: TraceEntry[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t) as TraceEntry);
    } catch {
      /* skip malformed */
    }
  }
  return out;
}

const ENC_PREFIX = '{"memtrace_seal_v1"';

// ── Recall ─────────────────────────────────────────────────────────────────────

export interface RecallHit {
  entry: TraceEntry;
  text: string;
  similarity: number;
  score: number;
  trustScore: number;
  sourceAnchorId: string;
  sourceAgentId: string;
  blobId: string;
  verified: boolean;
  verifyReason?: string;
}

export interface RecallOpts {
  topK?: number;
  trustWeight?: number;
  requireVerified?: boolean;
  /** Restrict to specific anchors; otherwise discover from recent Checkpoints. */
  anchorIds?: string[];
  maxAnchors?: number;
  maxSegmentsPerAnchor?: number;
}

export interface RecallResponse {
  hits: RecallHit[];
  candidateCount: number;
  anchorsScanned: number;
  backend: "local-deterministic";
}

/**
 * Run semantic recall against the live trace data, fully in the browser.
 */
export async function recall(query: string, opts: RecallOpts = {}): Promise<RecallResponse> {
  const topK = opts.topK ?? 6;
  const trustWeight = opts.trustWeight ?? 0.35;
  const requireVerified = opts.requireVerified ?? true;
  const maxAnchors = opts.maxAnchors ?? 8;
  const maxSegs = opts.maxSegmentsPerAnchor ?? 8;

  // 1. Determine source anchors.
  let anchorIds: string[];
  if (opts.anchorIds && opts.anchorIds.length > 0) {
    anchorIds = opts.anchorIds;
  } else {
    const recent = await queryCheckpoints(null, 200);
    const byAnchor = new Map<string, number>();
    for (const cp of recent) {
      if (!cp.anchorId) continue;
      const norm = cp.anchorId.toLowerCase();
      byAnchor.set(norm, Math.max(byAnchor.get(norm) ?? 0, cp.ts));
    }
    anchorIds = Array.from(byAnchor.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxAnchors)
      .map(([a]) => (a.startsWith("0x") ? a : `0x${a}`));
  }

  // 2. Gather verified candidates per anchor.
  interface Candidate {
    entry: TraceEntry;
    sourceAnchorId: string;
    sourceAgentId: string;
    blobId: string;
    verified: boolean;
    verifyReason?: string;
    trustScore: number;
  }
  const candidates: Candidate[] = [];
  let anchorsScanned = 0;

  for (const anchorId of anchorIds) {
    const info = await readAnchorInfo(anchorId);
    const cps = await queryCheckpoints(anchorId, 200);
    if (cps.length === 0) continue;
    anchorsScanned++;
    cps.sort((a, b) => b.ts - a.ts);

    // Trust = on-chain reputation. integrity from latest segment best-effort.
    let integrityClean = false;
    if (info?.latestBlobId && /^[A-Za-z0-9_-]{32,}$/.test(info.latestBlobId)) {
      const latest = await fetchBlobText(info.latestBlobId);
      if (latest && !latest.startsWith(ENC_PREFIX)) {
        const es = parseJsonl(latest);
        integrityClean = es.length > 0 && verifyChain(es).ok;
      } else if (latest) {
        integrityClean = true;
      }
    }
    const rep = computeReputation({
      entryCount: info?.entryCount ?? 0,
      checkpointCount: cps.length,
      sessionCount: info?.sessionCount ?? 0,
      latestCheckpointMs: cps.reduce((m, c) => Math.max(m, c.ts), 0),
      chainIntegrityClean: integrityClean,
    });

    for (const cp of cps.slice(0, maxSegs)) {
      const text = await fetchBlobText(cp.blobId);
      if (!text || text.startsWith(ENC_PREFIX)) continue;
      const entries = parseJsonl(text);
      if (entries.length === 0) continue;
      const chain = verifyChain(entries);
      const computedRoot = entries[entries.length - 1].hash ?? "";
      const onChainRoot = cp.rootHash ?? "";
      const rootOk =
        computedRoot.length > 0 && computedRoot.toLowerCase() === onChainRoot.toLowerCase();
      const verified = chain.ok && rootOk;
      const verifyReason = !chain.ok
        ? chain.reason
        : !rootOk
        ? `root mismatch: on-chain=${cp.rootHash} computed=${computedRoot}`
        : undefined;
      for (const entry of entries) {
        candidates.push({
          entry,
          sourceAnchorId: anchorId,
          sourceAgentId: info?.agentId ?? "",
          blobId: cp.blobId,
          verified,
          verifyReason,
          trustScore: rep.score,
        });
      }
    }
  }

  // 3. Rank.
  let pool = candidates;
  if (requireVerified) pool = pool.filter((c) => c.verified);
  const candidateCount = pool.length;
  if (pool.length === 0) {
    return { hits: [], candidateCount: candidates.length, anchorsScanned, backend: "local-deterministic" };
  }

  const queryVec = localEmbed(query);
  const hits: RecallHit[] = pool.map((c) => {
    const text = entryToText(c.entry);
    const similarity = cosineSimilarity(queryVec, localEmbed(text));
    const score = blendScore(similarity, c.trustScore / 100, trustWeight);
    return {
      entry: c.entry,
      text,
      similarity,
      score,
      trustScore: c.trustScore,
      sourceAnchorId: c.sourceAnchorId,
      sourceAgentId: c.sourceAgentId,
      blobId: c.blobId,
      verified: c.verified,
      verifyReason: c.verifyReason,
    };
  });

  hits.sort((a, b) => b.score - a.score);
  return { hits: hits.slice(0, topK), candidateCount, anchorsScanned, backend: "local-deterministic" };
}
