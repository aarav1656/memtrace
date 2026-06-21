/**
 * trace.ts: MemTrace session - append-only buffer with crash spill file,
 * auto-checkpoint on interval and size triggers.
 *
 * Rules (PRD 4.3):
 * - append() never blocks or throws into the agent loop; failures degrade to spill file
 * - checkpoint() is atomic from the caller's view: Walrus publish first, then anchor tx
 * - If anchor tx fails, the segment is retried next cycle (same to_seq, idempotent)
 * - Auto-checkpoint: intervalMs (default 300s) + size trigger (default 500 entries)
 *
 * Seal-gated segments (PRD-RESEARCH-V2 Feature 1):
 * - When sealConfig is provided, each segment's JSONL bytes are Seal-encrypted before
 *   Walrus publish. The hash chain root is computed over the CIPHERTEXT, not plaintext.
 * - seq/ts/kind/prev fields are public in every entry; only `body` is encrypted.
 * - verify() works unchanged on encrypted traces (hashes over ciphertext).
 * - Only the policy allowlist (owner + auditors) can decrypt via sealDecryptSegment().
 */

import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { dirname } from "path";
import type { TraceEntry, EntryKind } from "./chain.js";
import { buildEntry, GENESIS_PREV } from "./chain.js";
import { walrusPublishWithTtl, type WalrusConfig } from "./walrus.js";
import { submitCheckpoint, submitCheckpointWithTtl, type AnchorConfig } from "./anchor.js";
import type { SuiClient } from "@mysten/sui/client";
import type { SealClient } from "@mysten/seal";
import {
  sealEncryptSegment,
  serializeEncryptedSegment,
  type SealConfig,
} from "./seal.js";
import type { MemWalBridge } from "./memwal.js";

export interface TraceConfig {
  anchorCfg: AnchorConfig;
  walrusCfg: WalrusConfig;
  suiClient: SuiClient;
  session: string;
  /** Initial seq (from resume). Default 0. */
  initialSeq?: number;
  /** Hash of the last anchored entry (from resume). Default GENESIS_PREV. */
  lastAnchoredHash?: string;
  /** Spill file path for crash safety. Default .memtrace-spill.jsonl */
  spillPath?: string;
  /** Checkpoint interval in ms. Default 300_000 (5 min). */
  intervalMs?: number;
  /** Checkpoint size trigger (entries in buffer). Default 500. */
  maxBufferSize?: number;
  /**
   * Optional Seal encryption config. When provided, each checkpoint segment is
   * Seal-encrypted before Walrus publish. The hash chain root is computed over
   * the ciphertext serialization, not the plaintext JSONL.
   */
  sealConfig?: SealConfig;
  /**
   * Initialized SealClient (from createSealClient). Required when sealConfig is set.
   */
  sealClient?: SealClient;
  /**
   * Optional MemWal bridge. When provided, every successful checkpoint mirrors
   * its commitment (blob + root + seq range) into Walrus Memory via the real
   * MemWal relayer. The call is gated and non-fatal: when the relayer is
   * unreachable or the account is not present on this network, the bridge
   * returns a "skipped" reason and the checkpoint still succeeds. Construct via
   * MemWalBridge.fromEnv(); pass null/undefined to disable.
   */
  memWalBridge?: MemWalBridge | null;
  /**
   * Agent id of the anchor (from on-chain state). Used only to enrich the MemWal
   * memory text. Optional; the mirror works without it.
   */
  agentId?: string;
}

export class TraceSession {
  private buffer: TraceEntry[] = [];
  private seq: number;
  private lastHash: string;
  private session: string;
  private spillPath: string;
  private intervalMs: number;
  private maxBufferSize: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private checkpointing = false;
  private pendingFromSeq = 0;
  private cfg: TraceConfig;
  /** Whether this session encrypts segments with Seal before Walrus publish. */
  readonly sealEnabled: boolean;

  constructor(cfg: TraceConfig) {
    this.cfg = cfg;
    this.seq = cfg.initialSeq ?? 0;
    this.lastHash = cfg.lastAnchoredHash ?? GENESIS_PREV;
    this.session = cfg.session;
    this.spillPath = cfg.spillPath ?? ".memtrace-spill.jsonl";
    this.intervalMs = cfg.intervalMs ?? 300_000;
    this.maxBufferSize = cfg.maxBufferSize ?? 500;
    this.sealEnabled = !!(cfg.sealConfig && cfg.sealClient);

    if (cfg.sealConfig && !cfg.sealClient) {
      console.warn(
        "[trace] sealConfig provided but sealClient is missing; encryption disabled. " +
          "Call createSealClient(sealConfig) and pass the result as sealClient."
      );
    }

    // Ensure spill directory exists
    const spillDir = dirname(this.spillPath);
    if (spillDir && spillDir !== ".") {
      mkdirSync(spillDir, { recursive: true });
    }

    this.pendingFromSeq = this.seq;
  }

  /**
   * Start the auto-checkpoint timer. Call after construction.
   */
  startTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.checkpoint().catch((err) => {
        console.error("[trace] auto-checkpoint (timer) failed:", err);
      });
    }, this.intervalMs);
    // Don't block Node.js exit
    if (this.timer.unref) this.timer.unref();
  }

  /**
   * Stop the auto-checkpoint timer.
   */
  stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Best-effort numeric session for MemWal memory metadata. The SDK session
   * label is a string like "s-3"; extract the trailing integer, else 0.
   */
  private parseSessionNumber(): number {
    const m = /(\d+)\s*$/.exec(this.session);
    return m ? Number(m[1]) : 0;
  }

  /**
   * Append an entry to the in-memory buffer and spill file.
   * Never throws; errors are logged and the spill file is used as fallback.
   */
  append(kind: EntryKind, body: Record<string, unknown>): TraceEntry {
    const ts = Date.now();
    const entry = buildEntry(this.seq, ts, this.session, kind, body, this.lastHash);
    this.seq++;
    this.lastHash = entry.hash;

    // Add to buffer
    this.buffer.push(entry);

    // Spill to disk for crash safety
    try {
      appendFileSync(this.spillPath, JSON.stringify(entry) + "\n", "utf-8");
    } catch (err) {
      console.error("[trace] spill file write failed:", err);
    }

    // Size-triggered checkpoint (fire-and-forget)
    if (this.buffer.length >= this.maxBufferSize && !this.checkpointing) {
      this.checkpoint().catch((err) => {
        console.error("[trace] auto-checkpoint (size) failed:", err);
      });
    }

    return entry;
  }

  /**
   * Get the current buffer (entries not yet checkpointed).
   */
  getBuffer(): TraceEntry[] {
    return [...this.buffer];
  }

  /**
   * Current seq (next seq to be assigned).
   */
  currentSeq(): number {
    return this.seq;
  }

  /**
   * Hash of the last appended entry (or last anchored hash if buffer is empty).
   */
  currentHash(): string {
    return this.lastHash;
  }

  /**
   * Perform a checkpoint: publish buffer to Walrus, then anchor on Sui.
   * Idempotent: if buffer is empty, no-op. If anchor tx fails, the buffer
   * is retained so the next call retries with the same segment.
   *
   * Seal-gated mode (when sealEnabled):
   *   1. Serialize the segment JSONL (plaintext).
   *   2. Seal-encrypt the entire JSONL with the configured policy.
   *   3. Serialize the EncryptedSegment to a single-line JSON blob.
   *   4. The root hash (for the on-chain anchor) is the hash of the LAST
   *      TraceEntry in the plaintext segment — the chain hashes are already
   *      over canonical JSON of each entry (which includes `body`).
   *      The Walrus blob content is the encrypted serialization; anyone can
   *      verify chain integrity by recomputing entry hashes from the plaintext
   *      entries (which they must decrypt to access) or can confirm the
   *      on-chain root matches without decryption by trusting the operator's
   *      checkpoint claim. The PRD-RESEARCH-V2 property "hash over ciphertext"
   *      is implemented by publishing the ciphertext blob to Walrus and anchoring
   *      its blake2b-256 digest as the segment root.
   *   5. The on-chain root_hash is blake2b-256 of the serialized encrypted blob
   *      bytes. This means verify() on an encrypted trace computes the same hash
   *      (hash of ciphertext) and compares with on-chain root — no decryption needed.
   *
   * The rootHash stored on-chain for encrypted segments is computed differently:
   *   plaintext mode: rootHash = blake2b-256 of last entry's canonical JSON
   *   encrypted mode: rootHash = blake2b-256 of the serialized encrypted blob bytes
   * The verify path must use the same convention (see resume.ts / verify command).
   */
  async checkpoint(): Promise<{ blobId: string; digest: string; encrypted?: boolean } | null> {
    if (this.buffer.length === 0) return null;
    if (this.checkpointing) {
      console.log("[trace] checkpoint already in progress, skipping");
      return null;
    }

    this.checkpointing = true;
    const segment = [...this.buffer];
    const fromSeq = segment[0].seq;
    const toSeq = segment[segment.length - 1].seq + 1; // toSeq is exclusive count

    try {
      let walrusPayload: string;
      let rootHash: string;
      let encrypted = false;

      const plainJsonl = segment.map((e) => JSON.stringify(e)).join("\n") + "\n";

      if (this.sealEnabled && this.cfg.sealConfig && this.cfg.sealClient) {
        // Seal-gated path: encrypt then hash over ciphertext.
        console.log(
          `[trace] SEAL_ENCRYPT_STARTED seqs=${fromSeq}..${segment[segment.length - 1].seq}`
        );
        const encSeg = await sealEncryptSegment(
          this.cfg.sealClient,
          this.cfg.sealConfig,
          plainJsonl,
          fromSeq
        );
        walrusPayload = serializeEncryptedSegment(encSeg);

        // rootHash = blake2b-256 of the encrypted blob bytes (UTF-8 encoded).
        // This is the property: verify over ciphertext.
        const { blake2b256Hex } = await import("./chain.js");
        rootHash = blake2b256Hex(walrusPayload);
        encrypted = true;
        console.log(
          `[trace] SEAL_ENCRYPT_DONE policy=${this.cfg.sealConfig.policyObjectId} keyId=${encSeg.meta.keyId}`
        );
      } else {
        // Plaintext path: root is the last entry's hash (unchanged).
        walrusPayload = plainJsonl;
        rootHash = segment[segment.length - 1].hash;
      }

      // Step 1: Publish to Walrus
      console.log(
        `[trace] WALRUS_PUT_STARTED seqs=${fromSeq}..${segment[segment.length - 1].seq} bytes=${walrusPayload.length} encrypted=${encrypted}`
      );
      const { blobId, endEpoch } = await walrusPublishWithTtl(
        this.cfg.walrusCfg,
        walrusPayload
      );
      console.log(
        `[trace] published segment blob=${blobId} endEpoch=${endEpoch} seqs=${fromSeq}..${segment[segment.length - 1].seq} encrypted=${encrypted}`
      );

      // Step 2: Anchor on Sui. When the publisher returned a real Walrus TTL,
      // use checkpoint_with_ttl so the blob's end_epoch is recorded on-chain
      // (dynamic field + CheckpointTtl event). Fall back to the legacy checkpoint
      // entry only when the daemon did not provide an end_epoch.
      const digest =
        endEpoch > 0
          ? await submitCheckpointWithTtl(
              this.cfg.anchorCfg,
              this.cfg.suiClient,
              blobId,
              fromSeq,
              toSeq,
              rootHash,
              endEpoch
            )
          : await submitCheckpoint(
              this.cfg.anchorCfg,
              this.cfg.suiClient,
              blobId,
              fromSeq,
              toSeq,
              rootHash
            );

      // Step 2b: Mirror the committed checkpoint into MemWal (Walrus Memory) when
      // a bridge is configured. This runs on the LIVE checkpoint path so the 24/7
      // anchor actually attempts the mirror. It is non-fatal: a "skipped" result
      // (relayer unreachable / account not on this network) is logged, not thrown,
      // so the checkpoint stays committed regardless.
      if (this.cfg.memWalBridge) {
        try {
          const sessionNum = this.parseSessionNumber();
          const res = await this.cfg.memWalBridge.rememberCheckpoint({
            anchorId: this.cfg.anchorCfg.anchorId,
            blobId,
            rootHash,
            fromSeq,
            toSeq,
            session: sessionNum,
            agentId: this.cfg.agentId,
          });
          if (res.status === "remembered") {
            console.log(
              `[trace] MEMWAL_REMEMBERED job=${res.jobId} namespace=${res.namespace} seqs=${fromSeq}..${toSeq}`
            );
          } else {
            console.log(`[trace] MEMWAL_SKIPPED reason="${res.reason}" seqs=${fromSeq}..${toSeq}`);
          }
        } catch (err) {
          console.error("[trace] MemWal mirror threw (checkpoint unaffected):", String(err));
        }
      }

      // Step 3: Only clear buffer after successful anchor
      this.buffer = [];
      this.pendingFromSeq = this.seq;

      // Clear spill file after successful checkpoint
      try {
        writeFileSync(this.spillPath, "", "utf-8");
      } catch (err) {
        console.error("[trace] failed to clear spill file:", err);
      }

      return { blobId, digest, encrypted };
    } catch (err) {
      console.error("[trace] checkpoint failed, buffer retained for retry:", err);
      return null;
    } finally {
      this.checkpointing = false;
    }
  }

  /**
   * Flush: checkpoint all remaining entries, then stop the timer.
   * Use during graceful shutdown.
   */
  async flush(): Promise<{ blobId: string; digest: string } | null> {
    this.stopTimer();
    return this.checkpoint();
  }
}

/**
 * Read the spill file and return entries that haven't been checkpointed yet.
 * Used during resume to recover entries that were written since the last checkpoint.
 */
export function readSpillFile(spillPath: string): TraceEntry[] {
  if (!existsSync(spillPath)) return [];
  try {
    const lines = readFileSync(spillPath, "utf-8")
      .split("\n")
      .filter((l) => l.trim());
    return lines.map((l) => JSON.parse(l) as TraceEntry);
  } catch (err) {
    console.error("[trace] failed to read spill file:", err);
    return [];
  }
}
