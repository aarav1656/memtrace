/**
 * trace.ts: MemTrace session - append-only buffer with crash spill file,
 * auto-checkpoint on interval and size triggers.
 *
 * Rules (PRD 4.3):
 * - append() never blocks or throws into the agent loop; failures degrade to spill file
 * - checkpoint() is atomic from the caller's view: Walrus publish first, then anchor tx
 * - If anchor tx fails, the segment is retried next cycle (same to_seq, idempotent)
 * - Auto-checkpoint: intervalMs (default 300s) + size trigger (default 500 entries)
 */

import { createWriteStream, appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { dirname } from "path";
import type { TraceEntry, EntryKind } from "./chain.js";
import { buildEntry, GENESIS_PREV } from "./chain.js";
import { walrusPublish, type WalrusConfig } from "./walrus.js";
import { submitCheckpoint, submitStartSession, type AnchorConfig } from "./anchor.js";
import type { SuiClient } from "@mysten/sui/client";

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

  constructor(cfg: TraceConfig) {
    this.cfg = cfg;
    this.seq = cfg.initialSeq ?? 0;
    this.lastHash = cfg.lastAnchoredHash ?? GENESIS_PREV;
    this.session = cfg.session;
    this.spillPath = cfg.spillPath ?? ".memtrace-spill.jsonl";
    this.intervalMs = cfg.intervalMs ?? 300_000;
    this.maxBufferSize = cfg.maxBufferSize ?? 500;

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
   */
  async checkpoint(): Promise<{ blobId: string; digest: string } | null> {
    if (this.buffer.length === 0) return null;
    if (this.checkpointing) {
      console.log("[trace] checkpoint already in progress, skipping");
      return null;
    }

    this.checkpointing = true;
    const segment = [...this.buffer];
    const fromSeq = segment[0].seq;
    const toSeq = segment[segment.length - 1].seq + 1; // toSeq is exclusive count
    const rootHash = segment[segment.length - 1].hash;

    try {
      // Step 1: Publish segment to Walrus
      const jsonl = segment.map((e) => JSON.stringify(e)).join("\n") + "\n";
      console.log(`[trace] WALRUS_PUT_STARTED seqs=${fromSeq}..${segment[segment.length - 1].seq} bytes=${jsonl.length}`);
      const blobId = await walrusPublish(this.cfg.walrusCfg, jsonl);
      console.log(
        `[trace] published segment blob=${blobId} seqs=${fromSeq}..${segment[segment.length - 1].seq}`
      );

      // Step 2: Anchor on Sui
      const digest = await submitCheckpoint(
        this.cfg.anchorCfg,
        this.cfg.suiClient,
        blobId,
        fromSeq,
        toSeq,
        rootHash
      );

      // Step 3: Only clear buffer after successful anchor
      this.buffer = [];
      this.pendingFromSeq = this.seq;

      // Clear spill file after successful checkpoint
      try {
        writeFileSync(this.spillPath, "", "utf-8");
      } catch (err) {
        console.error("[trace] failed to clear spill file:", err);
      }

      return { blobId, digest };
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
