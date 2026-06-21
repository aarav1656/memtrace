/**
 * renew.ts: Walrus blob TTL renewal worker for MemTrace.
 *
 * The single biggest demo-day failure mode in the Walrus track is "judge loads the
 * demo after blob expiry and sees a 404". MemTrace makes blob TTL a first-class,
 * on-chain property (trace.move's TtlKey dynamic field, read via
 * readAnchorEndEpoch, plus the CheckpointTtl event's `end_epoch`) and this worker
 * keeps the latest anchored blob alive automatically.
 *
 * How renewal works on Walrus: republishing the SAME bytes with more storage epochs
 * yields the SAME blobId and the SAME root hash but a LATER endEpoch. The Move
 * contract's equal-seq path of checkpoint_with_ttl accepts this (blob_id and
 * root_hash match, so the EEqualSeqSubstitution guard passes) and advances only the
 * recorded end_epoch. So a renewal never rewrites what the anchor commits to; it
 * only extends the recorded and actual TTL. No mock: every call hits the real
 * publisher, real aggregator, and real Sui RPC.
 *
 * Usage:
 *   - One-shot:   await renewIfNeeded(...)  // checks TTL, republishes when low
 *   - In a feeder: call renewIfNeeded once per cycle (cheap when not near expiry)
 *
 * The 24/7 feeders already republish a fresh segment every cycle (each new
 * checkpoint stores fresh bytes with `epochs` ahead), so the on-chain head always
 * points at a freshly-stored blob. This worker is the explicit safety net for the
 * case where the head segment is NOT advancing (idle agent) but its blob is aging
 * toward expiry: it re-stores the exact same head bytes to push end_epoch forward.
 */

import type { SuiClient } from "@mysten/sui/client";
import { walrusFetch } from "./walrus.js";
import { walrusPublishWithTtl, type WalrusConfig } from "./walrus.js";
import {
  readAnchor,
  readAnchorEndEpoch,
  readWalrusEpoch,
  submitCheckpointWithTtl,
  type AnchorConfig,
} from "./anchor.js";

export interface RenewConfig {
  anchorCfg: AnchorConfig;
  walrusCfg: WalrusConfig;
  suiClient: SuiClient;
  /**
   * Renew when (end_epoch - currentEpoch) < thresholdEpochs. Default 3: republish
   * once the head blob has fewer than 3 Walrus epochs of life left. With the
   * default WALRUS_EPOCHS=15 store window this leaves a wide safety margin.
   */
  thresholdEpochs?: number;
}

export interface RenewResult {
  /** "renewed" | "ok" (no renewal needed) | "skipped" (no head blob / no TTL). */
  status: "renewed" | "ok" | "skipped";
  reason?: string;
  currentEpoch: number;
  /** end_epoch before this run. */
  endEpoch: number;
  /** end_epoch after renewal (only set when status === "renewed"). */
  newEndEpoch?: number;
  blobId?: string;
  /** Renewal checkpoint tx digest (only set when status === "renewed"). */
  digest?: string;
}

const DEFAULT_THRESHOLD = 3;

/**
 * Check the head blob's TTL against the current Walrus epoch and renew it (republish
 * the same bytes with a fresh store window, then re-anchor at the same seq with the
 * new end_epoch) when it is within `thresholdEpochs` of expiry.
 *
 * Returns a structured result; never throws into a caller loop unless reading the
 * anchor/epoch fails (those are real, surfaced errors with component prefixes).
 */
export async function renewIfNeeded(cfg: RenewConfig): Promise<RenewResult> {
  const threshold = cfg.thresholdEpochs ?? DEFAULT_THRESHOLD;

  const [anchor, currentEpoch, latestEndEpoch] = await Promise.all([
    readAnchor(cfg.suiClient, cfg.anchorCfg.anchorId),
    readWalrusEpoch(cfg.suiClient, cfg.anchorCfg.network),
    readAnchorEndEpoch(
      cfg.suiClient,
      cfg.anchorCfg.anchorId,
      cfg.anchorCfg.packageId
    ),
  ]);

  if (!anchor.latestBlobId) {
    return {
      status: "skipped",
      reason: "anchor has no head blob yet",
      currentEpoch,
      endEpoch: 0,
    };
  }
  if (!latestEndEpoch) {
    // Pre-TTL checkpoint (anchored before end_epoch existed). The next forward
    // checkpoint from the feeder records a TTL; we cannot renew TTL we never had.
    return {
      status: "skipped",
      reason: "head checkpoint predates end_epoch; advance the anchor to record TTL",
      currentEpoch,
      endEpoch: 0,
      blobId: anchor.latestBlobId,
    };
  }

  const remaining = latestEndEpoch - currentEpoch;
  if (remaining >= threshold) {
    return {
      status: "ok",
      reason: `${remaining} epoch(s) of TTL remain (threshold ${threshold})`,
      currentEpoch,
      endEpoch: latestEndEpoch,
      blobId: anchor.latestBlobId,
    };
  }

  // TTL is low: re-store the EXACT head bytes (fetched from the aggregator) with a
  // fresh store window. Same content => same blobId + same root, later endEpoch.
  console.log(
    `[renew] head blob ${anchor.latestBlobId} TTL low: end=${latestEndEpoch} cur=${currentEpoch} remaining=${remaining} < ${threshold}; republishing`
  );
  const bytes = await walrusFetch(cfg.walrusCfg, anchor.latestBlobId);
  const { blobId, endEpoch: newEndEpoch } = await walrusPublishWithTtl(
    cfg.walrusCfg,
    bytes
  );

  if (blobId !== anchor.latestBlobId) {
    // Should not happen for identical bytes; surface loudly rather than re-anchor a
    // different blob (which the substitution guard would reject anyway).
    return {
      status: "skipped",
      reason: `republish returned a DIFFERENT blobId (${blobId} != ${anchor.latestBlobId}); aborting renewal`,
      currentEpoch,
      endEpoch: latestEndEpoch,
      blobId: anchor.latestBlobId,
    };
  }

  // Re-anchor at the SAME seq (to_seq == entry_count): the equal-seq renewal path
  // advances only latest_end_epoch. blob_id and root_hash are unchanged.
  const digest = await submitCheckpointWithTtl(
    cfg.anchorCfg,
    cfg.suiClient,
    blobId,
    anchor.entryCount, // fromSeq (informational on an equal-seq renewal)
    anchor.entryCount, // toSeq == entry_count -> equal-seq path
    anchor.rootHash,
    newEndEpoch
  );

  console.log(
    `[renew] RENEWED blob=${blobId} endEpoch ${latestEndEpoch} -> ${newEndEpoch} digest=${digest}`
  );
  return {
    status: "renewed",
    currentEpoch,
    endEpoch: latestEndEpoch,
    newEndEpoch,
    blobId,
    digest,
  };
}
