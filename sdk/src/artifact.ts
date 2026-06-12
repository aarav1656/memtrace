/**
 * artifact.ts: logArtifact helper for ArtifactChain (ROADMAP-V2 item 6).
 *
 * Adds verified input-output blob lineage to a TraceSession.
 *
 * Body schema (artifact kind):
 *   role:              "input" | "output"
 *   blobId:            Walrus blob ID (base64url)
 *   contentHash:       hex sha256 of blob bytes (32 bytes = 64 hex chars)
 *   producedByAnchor?: anchor ID that produced this blob
 *   producedBySeq?:    seq of the artifact entry in the producing anchor
 *   label?:            human-readable name for the artifact
 *
 * Honest claims (PRD rule 7):
 *   contentHash proves blob identity across pipeline stages; it does NOT
 *   prove semantic quality or that the agent made good decisions.
 */

import { createHash } from "crypto";
import { walrusPublish, walrusFetch, type WalrusConfig } from "./walrus.js";
import type { TraceSession } from "./trace.js";
import type { TraceEntry } from "./chain.js";

export interface ArtifactBody {
  role: "input" | "output";
  blobId: string;
  contentHash: string; // hex sha256 of blob bytes
  producedByAnchor?: string;
  producedBySeq?: number;
  label?: string;
}

export interface LogArtifactOptions {
  /** "input" = consumed by this stage; "output" = produced by this stage. */
  role: "input" | "output";
  /**
   * Raw bytes of the blob. If provided, publish to Walrus and compute contentHash.
   * Exactly one of bytes or blobId must be provided.
   */
  bytes?: Uint8Array;
  /**
   * Existing Walrus blob ID. If provided, fetch from aggregator and verify
   * contentHash before logging. No unverified claims enter the trace.
   */
  blobId?: string;
  /** For input entries: the anchor that produced this blob. */
  producedBy?: { anchorId: string; seq: number };
  /** Human-readable name for this artifact. */
  label?: string;
}

/**
 * Compute sha256 over raw bytes, return lowercase hex (64 chars).
 */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Log an artifact entry on a TraceSession.
 *
 * If bytes are given: publishes them to Walrus first, then appends the artifact entry.
 * If blobId is given: fetches the blob from Walrus, computes contentHash, then appends.
 * Either way, contentHash is always computed from real bytes - no unverified claims.
 *
 * Returns the completed TraceEntry.
 */
export async function logArtifact(
  session: TraceSession,
  walrusCfg: WalrusConfig,
  opts: LogArtifactOptions
): Promise<TraceEntry> {
  if (!opts.bytes && !opts.blobId) {
    throw new Error("[artifact] exactly one of bytes or blobId must be provided");
  }
  if (opts.bytes && opts.blobId) {
    throw new Error("[artifact] only one of bytes or blobId may be provided, not both");
  }

  let blobId: string;
  let contentHash: string;

  if (opts.bytes) {
    // Publish bytes to Walrus, compute hash from the same bytes
    console.log(`[artifact] publishing ${opts.bytes.length} bytes to Walrus...`);
    blobId = await walrusPublish(walrusCfg, opts.bytes);
    contentHash = sha256Hex(opts.bytes);
    console.log(`[artifact] published blob=${blobId} contentHash=${contentHash.slice(0, 16)}...`);
  } else {
    // Fetch existing blob, verify by computing hash from fetched bytes
    const existingBlobId = opts.blobId as string;
    console.log(`[artifact] fetching blob=${existingBlobId} for hash verification...`);
    const fetched = await walrusFetch(walrusCfg, existingBlobId);
    contentHash = sha256Hex(fetched);
    blobId = existingBlobId;
    console.log(`[artifact] verified blob=${blobId} contentHash=${contentHash.slice(0, 16)}...`);
  }

  const body: Record<string, unknown> = {
    role: opts.role,
    blobId,
    contentHash,
  };

  if (opts.producedBy) {
    body["producedByAnchor"] = opts.producedBy.anchorId;
    body["producedBySeq"] = opts.producedBy.seq;
  }

  if (opts.label !== undefined) {
    body["label"] = opts.label;
  }

  const entry = session.append("artifact", body);
  console.log(`[artifact] logged seq=${entry.seq} role=${opts.role} blob=${blobId.slice(0, 16)}...`);
  return entry;
}
