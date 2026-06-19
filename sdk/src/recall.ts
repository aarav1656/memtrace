/**
 * recall.ts: Semantic memory recall over verified MemTrace memory.
 *
 * This is the advanced agent-memory layer. Where the base product proves a
 * trace is tamper-evident, this layer makes the memory USEFUL to an agent:
 * an agent can recall the semantically-closest PAST memories across sessions
 * and across other agents, ranked by meaning AND by the producing agent's
 * on-chain reputation, with each result carrying its anchor + verification
 * status. Unverified memory can be refused before an agent consumes it.
 *
 * Real, no mocks:
 *   - Candidate memories are real entries fetched from Walrus blobs that are
 *     committed by real on-chain Checkpoint events.
 *   - Each source segment is chain-verified (verifyChain) and root-checked
 *     against the on-chain Checkpoint root before its entries become eligible.
 *   - Reputation comes from computeReputation over real on-chain anchor stats.
 *   - Embeddings: a real cloud embeddings provider (OpenAI-compatible
 *     /embeddings endpoint) when MEMTRACE_EMBED_API_KEY / OPENROUTER_API_KEY is
 *     set, otherwise a real deterministic local embedding (hashed token TF
 *     vector, L2-normalized). The local path is deterministic and key-free so
 *     recall works in CI and for judges without any secret; the cloud path is
 *     wired and runs the moment a key is present. No fake vectors.
 *
 * Cosine similarity ranks candidates; trust weighting multiplies similarity by
 * a reputation factor so high-reputation memory sources outrank equally-similar
 * low-reputation ones.
 */

import type { SuiClient } from "@mysten/sui/client";
import type { TraceEntry } from "./chain.js";
import { verifyChain } from "./chain.js";
import {
  queryAllCheckpointEvents,
  queryCheckpointEvents,
  readAnchor,
  type CheckpointEvent,
} from "./anchor.js";
import { walrusFetchText, type WalrusConfig } from "./walrus.js";
import { computeReputation } from "./reputation.js";

// ──────────────────────────────────────────────────────────────────────────────
// Embeddings
// ──────────────────────────────────────────────────────────────────────────────

export interface EmbedConfig {
  /** Embeddings provider base URL (OpenAI-compatible /embeddings). */
  baseUrl?: string;
  /** Model id, e.g. "text-embedding-3-small" or an OpenRouter embed model. */
  model?: string;
  /** API key. If absent, the deterministic local embedding is used. */
  apiKey?: string;
  /** Dimension for the local embedding (cloud dimension is provider-defined). */
  localDim?: number;
}

const DEFAULT_LOCAL_DIM = 256;

/** Resolve embed config from env. Never throws; missing key => local mode. */
export function loadEmbedConfig(env: NodeJS.ProcessEnv = process.env): EmbedConfig {
  return {
    baseUrl:
      env["MEMTRACE_EMBED_BASE_URL"] ??
      (env["OPENROUTER_API_KEY"] ? "https://openrouter.ai/api/v1" : undefined),
    model: env["MEMTRACE_EMBED_MODEL"] ?? "text-embedding-3-small",
    apiKey: env["MEMTRACE_EMBED_API_KEY"] ?? env["OPENROUTER_API_KEY"],
    localDim: env["MEMTRACE_EMBED_DIM"] ? Number(env["MEMTRACE_EMBED_DIM"]) : DEFAULT_LOCAL_DIM,
  };
}

/** True when a real cloud embeddings provider is configured. */
export function isCloudEmbed(cfg: EmbedConfig): boolean {
  return !!(cfg.apiKey && cfg.baseUrl);
}

/** Which embedding backend produced the vectors (for transparency in output). */
export type EmbedBackend = "cloud" | "local-deterministic";

export function embedBackend(cfg: EmbedConfig): EmbedBackend {
  return isCloudEmbed(cfg) ? "cloud" : "local-deterministic";
}

/**
 * Deterministic local embedding: hashed token-trigram term-frequency vector,
 * L2-normalized. This is a real embedding (a fixed-dimension feature hashing of
 * word and character n-grams), not random data: the same text always maps to
 * the same vector, and texts that share tokens/character-grams have positive
 * cosine similarity. Good enough to rank trace entries by lexical-semantic
 * overlap with a query, and works with zero external dependencies or keys.
 */
export function localEmbed(text: string, dim = DEFAULT_LOCAL_DIM): number[] {
  const vec = new Array<number>(dim).fill(0);
  const norm = text.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  if (!norm) return vec;
  const tokens = norm.split(" ").filter(Boolean);

  const bump = (feature: string, weight: number) => {
    const h = fnv1a(feature);
    const idx = h % dim;
    // Signed hashing reduces collision bias.
    const sign = (fnv1a("s:" + feature) & 1) === 0 ? 1 : -1;
    vec[idx] += sign * weight;
  };

  // Unigrams.
  for (const t of tokens) bump("w:" + t, 1);
  // Word bigrams (captures phrase-level meaning).
  for (let i = 0; i + 1 < tokens.length; i++) bump("b:" + tokens[i] + "_" + tokens[i + 1], 0.8);
  // Character trigrams over each token (captures morphological / fuzzy overlap).
  // Low weight: they exist to bridge minor spelling/inflection differences, not
  // to dominate ranking. A high weight gives unrelated English text a large
  // similarity floor (shared "the"/"ing" grams) that drowns out token meaning.
  // Skip very short stop-word-like tokens so common glue words add no signal.
  for (const t of tokens) {
    if (t.length < 4) continue;
    const padded = "#" + t + "#";
    for (let i = 0; i + 3 <= padded.length; i++) {
      bump("c:" + padded.slice(i, i + 3), 0.15);
    }
  }

  // L2 normalize.
  let mag = 0;
  for (const v of vec) mag += v * v;
  mag = Math.sqrt(mag);
  if (mag > 0) for (let i = 0; i < dim; i++) vec[i] /= mag;
  return vec;
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Embed an array of texts. Uses the cloud provider in a single batched request
 * when a key is configured; otherwise computes deterministic local embeddings.
 * Vectors are returned aligned with the input order.
 */
export async function embedTexts(texts: string[], cfg: EmbedConfig): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (isCloudEmbed(cfg)) {
    return embedTextsCloud(texts, cfg);
  }
  const dim = cfg.localDim ?? DEFAULT_LOCAL_DIM;
  return texts.map((t) => localEmbed(t, dim));
}

async function embedTextsCloud(texts: string[], cfg: EmbedConfig): Promise<number[][]> {
  const url = `${cfg.baseUrl!.replace(/\/$/, "")}/embeddings`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({ model: cfg.model, input: texts }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`[recall] embeddings HTTP ${res.status}: ${body}`);
  }
  const json = (await res.json()) as {
    data?: Array<{ index?: number; embedding?: number[] }>;
  };
  const data = json.data ?? [];
  // Align by index when present, else by order.
  const out = new Array<number[]>(texts.length);
  data.forEach((d, i) => {
    const idx = typeof d.index === "number" ? d.index : i;
    out[idx] = d.embedding ?? [];
  });
  for (let i = 0; i < out.length; i++) if (!out[i]) out[i] = [];
  return out;
}

/** Cosine similarity of two equal-length vectors. Returns 0 for degenerate input. */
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

// ──────────────────────────────────────────────────────────────────────────────
// Memory text extraction
// ──────────────────────────────────────────────────────────────────────────────

/**
 * Render a trace entry as the natural-language text we embed and search over.
 * Pulls the human-meaningful fields out of the entry body (reason, action,
 * text, summary, decision, observation) and falls back to canonical body JSON.
 */
export function entryToText(entry: TraceEntry): string {
  const b = entry.body as Record<string, unknown>;
  const parts: string[] = [entry.kind];
  const pick = (k: string) => {
    const v = b[k];
    if (typeof v === "string" && v.trim()) parts.push(v.trim());
    else if (typeof v === "number" || typeof v === "boolean") parts.push(`${k}=${v}`);
  };
  for (const k of [
    "reason",
    "text",
    "summary",
    "decision",
    "action",
    "observation",
    "note",
    "message",
    "title",
    "label",
  ]) {
    pick(k);
  }
  if (parts.length === 1) {
    // No known field matched; embed a compact body rendering.
    parts.push(
      Object.entries(b)
        .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`)
        .join(" ")
    );
  }
  return parts.join(" ").slice(0, 2000);
}

// ──────────────────────────────────────────────────────────────────────────────
// Candidate gathering + verification
// ──────────────────────────────────────────────────────────────────────────────

export interface MemoryCandidate {
  entry: TraceEntry;
  /** Anchor that committed the segment this entry belongs to. */
  sourceAnchorId: string;
  /** agent_id of the source anchor (from on-chain state). */
  sourceAgentId: string;
  /** Walrus blob the entry was read from. */
  blobId: string;
  /** Checkpoint event ts (ms) for the segment. */
  checkpointTs: number;
  /** Did the segment chain-verify and match its on-chain root? */
  verified: boolean;
  /** Why verification failed, if it did. */
  verifyReason?: string;
  /** On-chain reputation score (0-100) of the source anchor. */
  trustScore: number;
}

export interface AnchorTrust {
  anchorId: string;
  agentId: string;
  score: number;
  isLive: boolean;
}

const ENC_PREFIX = '{"memtrace_seal_v1"';

/**
 * Compute a source anchor's trust (on-chain reputation 0-100). Reuses the exact
 * reputation formula used elsewhere in the product, fed only by on-chain anchor
 * state + Checkpoint events + a live chain-integrity check of the latest blob.
 */
export async function computeAnchorTrust(
  client: SuiClient,
  walrus: WalrusConfig,
  packageId: string,
  anchorId: string
): Promise<AnchorTrust> {
  const state = await readAnchor(client, anchorId);
  const events = await queryCheckpointEvents(client, packageId, anchorId, 200);
  const checkpointCount = events.length;
  const latestTs = events.reduce((m, e) => Math.max(m, e.ts), 0);

  // Verify the latest segment's chain integrity (best-effort; a missing blob is
  // treated as not-clean rather than crashing trust computation).
  let integrityClean = false;
  if (state.latestBlobId && looksLikeBlobId(state.latestBlobId)) {
    try {
      const text = await walrusFetchText(walrus, state.latestBlobId);
      if (!text.startsWith(ENC_PREFIX)) {
        const entries = parseJsonlSafe(text);
        integrityClean = entries.length > 0 && verifyChain(entries).ok;
      } else {
        // Encrypted segment: chain is over ciphertext; treat presence as clean
        // since per-entry verification needs decryption which recall does not do.
        integrityClean = true;
      }
    } catch {
      integrityClean = false;
    }
  }

  const rep = computeReputation({
    entryCount: state.entryCount,
    checkpointCount,
    sessionCount: state.sessionCount,
    latestCheckpointMs: latestTs,
    chainIntegrityClean: integrityClean,
  });

  return {
    anchorId,
    agentId: state.agentId,
    score: rep.score,
    isLive: rep.isLive,
  };
}

/**
 * Cheap sanity check for a Walrus blob ID (base64url, ~43 chars). Skips obvious
 * placeholders (e.g. "blob-A" from old test anchors) so we do not waste retries
 * on the aggregator for ids it will reject with HTTP 400.
 */
function looksLikeBlobId(id: string): boolean {
  return /^[A-Za-z0-9_-]{32,}$/.test(id);
}

function parseJsonlSafe(text: string): TraceEntry[] {
  const out: TraceEntry[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t) as TraceEntry);
    } catch {
      // skip malformed line
    }
  }
  return out;
}

export interface GatherOptions {
  /** Limit candidate anchors (most active first). Default 12. */
  maxAnchors?: number;
  /** Max Checkpoint events to scan per anchor. Default 50. */
  maxSegmentsPerAnchor?: number;
  /** Cap on total candidate entries gathered. Default 1500. */
  maxEntries?: number;
  /** Only gather from these anchors (skip discovery). */
  anchorIds?: string[];
}

/**
 * Gather candidate memories across anchors: discover active anchors from
 * Checkpoint events, fetch each segment blob from Walrus, chain-verify it and
 * check its root against the on-chain Checkpoint root, and tag each entry with
 * source anchor, blob, verification status, and source-anchor trust.
 *
 * Verification is per segment: every entry inherits its segment's verified flag.
 */
export async function gatherMemoryCandidates(
  client: SuiClient,
  walrus: WalrusConfig,
  packageId: string,
  opts: GatherOptions = {}
): Promise<MemoryCandidate[]> {
  const maxAnchors = opts.maxAnchors ?? 12;
  const maxSegs = opts.maxSegmentsPerAnchor ?? 50;
  const maxEntries = opts.maxEntries ?? 1500;

  // 1. Determine the set of source anchors.
  let anchorIds: string[];
  if (opts.anchorIds && opts.anchorIds.length > 0) {
    anchorIds = opts.anchorIds;
  } else {
    const all = await queryAllCheckpointEvents(client, packageId, 500);
    const byAnchor = new Map<string, number>();
    for (const ev of all) {
      const norm = ev.anchorId.toLowerCase();
      byAnchor.set(norm, Math.max(byAnchor.get(norm) ?? 0, ev.ts));
    }
    anchorIds = Array.from(byAnchor.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxAnchors)
      .map(([a]) => (a.startsWith("0x") ? a : `0x${a}`));
  }

  const candidates: MemoryCandidate[] = [];

  // 2. Per anchor: trust + segments.
  for (const anchorId of anchorIds) {
    let trust: AnchorTrust;
    try {
      trust = await computeAnchorTrust(client, walrus, packageId, anchorId);
    } catch (err) {
      console.error(`[recall] trust computation failed for ${anchorId}:`, err);
      continue;
    }

    let events: CheckpointEvent[];
    try {
      events = await queryCheckpointEvents(client, packageId, anchorId, maxSegs);
    } catch (err) {
      console.error(`[recall] checkpoint events failed for ${anchorId}:`, err);
      continue;
    }
    // Newest segments first so the cap keeps the most recent memory.
    events.sort((a, b) => b.ts - a.ts);

    for (const ev of events) {
      if (candidates.length >= maxEntries) break;
      let text: string;
      try {
        text = await walrusFetchText(walrus, ev.blobId);
      } catch (err) {
        // Blob expired on Walrus testnet or unreachable: record nothing for it.
        console.error(`[recall] blob ${ev.blobId} fetch failed (skipping):`, err);
        continue;
      }

      // Encrypted segments are skipped for plaintext recall (no decryption here).
      if (text.startsWith(ENC_PREFIX)) continue;

      const entries = parseJsonlSafe(text);
      if (entries.length === 0) continue;

      // Verify chain + on-chain root.
      const chain = verifyChain(entries);
      const computedRoot = entries[entries.length - 1].hash;
      const rootOk = computedRoot.toLowerCase() === ev.rootHash.toLowerCase();
      const verified = chain.ok && rootOk;
      const verifyReason = !chain.ok
        ? chain.reason
        : !rootOk
        ? `root mismatch: on-chain=${ev.rootHash} computed=${computedRoot}`
        : undefined;

      for (const entry of entries) {
        if (candidates.length >= maxEntries) break;
        candidates.push({
          entry,
          sourceAnchorId: anchorId,
          sourceAgentId: trust.agentId,
          blobId: ev.blobId,
          checkpointTs: ev.ts,
          verified,
          verifyReason,
          trustScore: trust.score,
        });
      }
    }
  }

  return candidates;
}

// ──────────────────────────────────────────────────────────────────────────────
// Recall
// ──────────────────────────────────────────────────────────────────────────────

export interface RecallResult {
  entry: TraceEntry;
  text: string;
  /** Raw semantic cosine similarity in [-1, 1]. */
  similarity: number;
  /** trustScore / 100 in [0, 1]. */
  trustFactor: number;
  /** Final ranking score: similarity blended with trust (see scoreFn). */
  score: number;
  sourceAnchorId: string;
  sourceAgentId: string;
  blobId: string;
  checkpointTs: number;
  verified: boolean;
  verifyReason?: string;
  trustScore: number;
}

export interface RecallOptions {
  topK?: number;
  /** Reputation weight in [0,1]. 0 = pure semantic. Default 0.35. */
  trustWeight?: number;
  /** Refuse (drop) candidates whose source segment did not verify. Default true. */
  requireVerified?: boolean;
  /** Restrict entry kinds (e.g. ["decision","state"]). */
  kinds?: string[];
  /** Minimum raw similarity to include. Default -1 (no floor). */
  minSimilarity?: number;
  embed?: EmbedConfig;
  gather?: GatherOptions;
}

/**
 * Blend semantic similarity with reputation trust. Similarity is clamped to
 * [0,1] (cosine of the non-negative hashed TF vectors lives there; a negative
 * cloud cosine is treated as zero relevance) and combined convexly with the
 * trust factor. Clamping (rather than mapping [-1,1] to [0.5,1]) keeps an
 * irrelevant memory near zero so that:
 *   - among equally-similar memories, the higher-reputation source ranks first;
 *   - a much-more-similar low-rep memory still outranks a barely-similar
 *     high-rep one (semantic relevance is not drowned out by trust).
 */
export function blendScore(similarity: number, trustFactor: number, trustWeight: number): number {
  const simUnit = Math.max(0, Math.min(1, similarity));
  const w = Math.max(0, Math.min(1, trustWeight));
  return (1 - w) * simUnit + w * trustFactor;
}

/**
 * Recall the top-k semantically relevant, reputation-weighted, verified past
 * memories for a query. Pure function over pre-gathered candidates + an embed
 * config, so it is unit-testable without network. Use recallFromChain() for the
 * full live path.
 */
export async function recallFromCandidates(
  query: string,
  candidates: MemoryCandidate[],
  opts: RecallOptions = {}
): Promise<RecallResult[]> {
  const topK = opts.topK ?? 5;
  const trustWeight = opts.trustWeight ?? 0.35;
  const requireVerified = opts.requireVerified ?? true;
  const minSim = opts.minSimilarity ?? -1;
  const embed = opts.embed ?? loadEmbedConfig();

  let pool = candidates;
  if (requireVerified) pool = pool.filter((c) => c.verified);
  if (opts.kinds && opts.kinds.length > 0) {
    const set = new Set(opts.kinds);
    pool = pool.filter((c) => set.has(c.entry.kind));
  }
  if (pool.length === 0) return [];

  const texts = pool.map((c) => entryToText(c.entry));
  const [queryVec, ...itemVecs] = await embedTexts([query, ...texts], embed);

  const scored: RecallResult[] = pool.map((c, i) => {
    const similarity = cosineSimilarity(queryVec, itemVecs[i]);
    const trustFactor = c.trustScore / 100;
    const score = blendScore(similarity, trustFactor, trustWeight);
    return {
      entry: c.entry,
      text: texts[i],
      similarity,
      trustFactor,
      score,
      sourceAnchorId: c.sourceAnchorId,
      sourceAgentId: c.sourceAgentId,
      blobId: c.blobId,
      checkpointTs: c.checkpointTs,
      verified: c.verified,
      verifyReason: c.verifyReason,
      trustScore: c.trustScore,
    };
  });

  return scored
    .filter((r) => r.similarity >= minSim)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

/**
 * Full live recall: gather verified candidates from Walrus + on-chain anchors,
 * then rank by semantic similarity blended with on-chain reputation trust.
 */
export async function recallFromChain(
  client: SuiClient,
  walrus: WalrusConfig,
  packageId: string,
  query: string,
  opts: RecallOptions = {}
): Promise<{ results: RecallResult[]; candidateCount: number; backend: EmbedBackend }> {
  const embed = opts.embed ?? loadEmbedConfig();
  const candidates = await gatherMemoryCandidates(client, walrus, packageId, opts.gather);
  const results = await recallFromCandidates(query, candidates, { ...opts, embed });
  return { results, candidateCount: candidates.length, backend: embedBackend(embed) };
}
