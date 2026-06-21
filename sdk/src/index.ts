/**
 * @memtrace/core: TypeScript SDK for MemTrace.
 *
 * Public API per PRD 4.3. Usage:
 *
 *   const trace = await MemTrace.open({ suiNetwork, anchorId, capId, signer, walrus });
 *   trace.append({ kind: "decision", body: {...} });
 *   await trace.checkpoint();
 *   const resumed = await MemTrace.resume({ anchorId, walrus, suiNetwork });
 *   resumed.state    -> last `state` entry body
 *   resumed.tail(n)  -> last n entries
 *   resumed.verify() -> recompute chain vs on-chain root, throws on mismatch
 *
 * MemWal bridge (remember/recall) ships as a real, env-gated integration here
 * (see memwal.ts and MemWalBridge below). It uses the real @mysten-incubation/memwal
 * server client. The bridge is ACTIVE when MEMWAL_KEY + MEMWAL_ACCOUNT_ID are set
 * and the relayer is reachable; otherwise rememberCheckpoint() returns a "skipped"
 * result with a reason (the public relayer reports network=mainnet, so a testnet
 * account is not present). The same code path runs the moment a reachable account
 * is configured - it is wired, not absent.
 * See KNOWN-RPC-ISSUES.md item 5, PRD section 13 Q1, and BUILD-PLAN Phase 5.
 */

import { SuiClient, getFullnodeUrl } from "@mysten/sui/client";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { TraceSession, type TraceConfig } from "./trace.js";
import { MemWalBridge } from "./memwal.js";
import { resumeTrace, type ResumeResult } from "./resume.js";
import { readAnchor, submitStartSession, type AnchorConfig, type AnchorState } from "./anchor.js";
import { type WalrusConfig } from "./walrus.js";
import type { TraceEntry, EntryKind } from "./chain.js";

export { verifyChain, verifyChainWithRoot, computeEntryHash, canonicalJson, buildEntry, GENESIS_PREV, blake2b256Hex, blake2b256HexFromBytes } from "./chain.js";
export type { TraceEntry, EntryKind, VerifyResult } from "./chain.js";
export { walrusPublish, walrusPublishWithTtl, walrusFetch, walrusFetchText } from "./walrus.js";
export type { WalrusConfig, WalrusPublishResult } from "./walrus.js";
export { publishQuilt, fetchQuiltPatch, buildQuiltBytes } from "./walrus-quilt.js";
export type { QuiltSegment, QuiltPublishResult, QuiltEncodeResult } from "./walrus-quilt.js";
export { readAnchor, submitCheckpoint, submitCheckpointWithTtl, readAnchorEndEpoch, submitStartSession, queryCheckpointEvents, queryAllCheckpointEvents, makeSuiClient, readWalrusEpoch } from "./anchor.js";
export type { AnchorConfig, AnchorState, CheckpointEvent } from "./anchor.js";
export { renewIfNeeded } from "./renew.js";
export type { RenewConfig, RenewResult } from "./renew.js";
export { resumeTrace } from "./resume.js";
export type { ResumeResult } from "./resume.js";
export { TraceSession, readSpillFile } from "./trace.js";
export type { TraceConfig } from "./trace.js";
export { logArtifact, sha256Hex } from "./artifact.js";
export type { ArtifactBody, LogArtifactOptions } from "./artifact.js";
export { buildLineageGraph, renderLineageAscii } from "./lineage.js";
export type { LineageNode, LineageEdge, LineageGraph } from "./lineage.js";
export { loadSignerFromKeystore, loadMemTraceEnv } from "./load-env.js";
export type { MemTraceEnv } from "./load-env.js";
export { computeReputation } from "./reputation.js";
export type { ReputationInput, ReputationResult, ReputationBreakdown } from "./reputation.js";
export { readRegistryEntries, queryRegisteredEvents, registerAnchor, isRegistered } from "./registry.js";
export type { AgentRegistryEntry, AgentRegistrySummary } from "./registry.js";
export {
  sealEncryptSegment,
  sealDecryptSegment,
  serializeEncryptedSegment,
  parseEncryptedSegmentBlob,
  isEncryptedSegmentBlob,
  deriveSegmentKeyId,
  createSealClient,
  SEAL_KEY_SERVERS_TESTNET,
  SEAL_COMMITTEE_TESTNET,
} from "./seal.js";
export type {
  SealConfig,
  EncryptedSegment,
  EncryptedSegmentMeta,
} from "./seal.js";
export {
  localEmbed,
  embedTexts,
  loadEmbedConfig,
  isCloudEmbed,
  embedBackend,
  cosineSimilarity,
  entryToText,
  computeAnchorTrust,
  gatherMemoryCandidates,
  blendScore,
  recallFromCandidates,
  recallFromChain,
} from "./recall.js";
export type {
  EmbedConfig,
  EmbedBackend,
  MemoryCandidate,
  AnchorTrust,
  GatherOptions,
  RecallResult,
  RecallOptions,
} from "./recall.js";
export {
  MemWalBridge,
  loadMemWalConfigFromEnv,
  checkpointToMemoryText,
} from "./memwal.js";
export type {
  MemWalBridgeConfig,
  CheckpointMemory,
  RememberCheckpointResult,
} from "./memwal.js";

export interface MemTraceOpenOptions {
  suiNetwork: "testnet" | "mainnet";
  anchorId: string;
  capId: string;
  /** Ed25519Keypair for checkpoint transactions. */
  signer: Ed25519Keypair;
  walrus: {
    publisherUrl: string;
    aggregatorUrl: string;
    epochs: number;
  };
  packageId: string;
  session?: string;
  /** Starting seq (from resume, or 0 for new trace). */
  initialSeq?: number;
  /** Hash of last anchored entry (from resume). */
  lastAnchoredHash?: string;
  spillPath?: string;
  intervalMs?: number;
  maxBufferSize?: number;
  /** If true, emit a start_session event on Sui and increment session_count. */
  startSession?: boolean;
  /**
   * MemWal mirror control. When `memWalBridge` is provided it is used as-is.
   * Otherwise, if `memWalFromEnv` is true (default), MemWalBridge.fromEnv() is
   * attempted so the live checkpoint path mirrors into Walrus Memory whenever
   * MEMWAL_KEY + MEMWAL_ACCOUNT_ID are configured. Pass `memWalFromEnv: false`
   * to opt out entirely.
   */
  memWalBridge?: MemWalBridge | null;
  memWalFromEnv?: boolean;
}

export interface MemTraceResumeOptions {
  suiNetwork: "testnet" | "mainnet";
  anchorId: string;
  walrus: {
    aggregatorUrl: string;
    publisherUrl?: string;
    epochs?: number;
  };
}

/**
 * Main MemTrace class. Use MemTrace.open() for a new or continuing session,
 * or MemTrace.resume() for read-only inspection of an existing trace.
 */
export class MemTrace {
  private session: TraceSession;
  private suiClient: SuiClient;
  private walrusCfg: WalrusConfig;
  private anchorCfg: AnchorConfig;
  private anchorId: string;

  private constructor(
    session: TraceSession,
    suiClient: SuiClient,
    walrusCfg: WalrusConfig,
    anchorCfg: AnchorConfig
  ) {
    this.session = session;
    this.suiClient = suiClient;
    this.walrusCfg = walrusCfg;
    this.anchorCfg = anchorCfg;
    this.anchorId = anchorCfg.anchorId;
  }

  /**
   * Open a MemTrace session. Reads the current anchor state from Sui,
   * optionally emits a start_session event, and sets up the local buffer.
   */
  static async open(opts: MemTraceOpenOptions): Promise<MemTrace> {
    const suiClient = new SuiClient({ url: getFullnodeUrl(opts.suiNetwork) });

    const walrusCfg: WalrusConfig = {
      publisherUrl: opts.walrus.publisherUrl,
      aggregatorUrl: opts.walrus.aggregatorUrl,
      epochs: opts.walrus.epochs,
    };

    const anchorCfg: AnchorConfig = {
      network: opts.suiNetwork,
      packageId: opts.packageId,
      anchorId: opts.anchorId,
      capId: opts.capId,
      signer: opts.signer,
    };

    // Read current anchor state to get initial seq and hash
    const anchor = await readAnchor(suiClient, opts.anchorId);

    // Determine session label
    const sessionLabel = opts.session ?? `s-${anchor.sessionCount + 1}`;

    // Emit start_session if requested
    if (opts.startSession) {
      await submitStartSession(anchorCfg, suiClient);
    }

    // Resolve the MemWal bridge for the live checkpoint path. An explicit bridge
    // wins; otherwise build from env unless opted out. Build is null when
    // MEMWAL_KEY + MEMWAL_ACCOUNT_ID are not both present (the common testnet
    // case), so this is safe to leave on by default.
    const memWalFromEnv = opts.memWalFromEnv ?? true;
    const memWalBridge =
      opts.memWalBridge !== undefined
        ? opts.memWalBridge
        : memWalFromEnv
        ? MemWalBridge.fromEnv()
        : null;
    if (memWalBridge) {
      console.log("[memtrace] MemWal bridge active on checkpoint path");
    } else {
      console.log(
        "[memtrace] MemWal bridge inactive (MEMWAL_KEY/MEMWAL_ACCOUNT_ID not both set); checkpoints will not mirror"
      );
    }

    const traceCfg: TraceConfig = {
      anchorCfg,
      walrusCfg,
      suiClient,
      session: sessionLabel,
      initialSeq: opts.initialSeq ?? anchor.entryCount,
      lastAnchoredHash: opts.lastAnchoredHash ?? anchor.rootHash,
      spillPath: opts.spillPath,
      intervalMs: opts.intervalMs,
      maxBufferSize: opts.maxBufferSize,
      memWalBridge,
      agentId: anchor.agentId,
    };

    const traceSession = new TraceSession(traceCfg);
    traceSession.startTimer();

    return new MemTrace(traceSession, suiClient, walrusCfg, anchorCfg);
  }

  /**
   * Append an entry to the local buffer. Sync, never blocks, hash-chained.
   */
  append(entry: { kind: EntryKind; body: Record<string, unknown> }): TraceEntry {
    return this.session.append(entry.kind, entry.body);
  }

  /**
   * Perform a checkpoint: publish the current buffer to Walrus and anchor on Sui.
   * Idempotent. Returns null if buffer is empty.
   */
  async checkpoint(): Promise<{ blobId: string; digest: string } | null> {
    return this.session.checkpoint();
  }

  /**
   * Flush all pending entries and stop the auto-checkpoint timer.
   */
  async flush(): Promise<{ blobId: string; digest: string } | null> {
    return this.session.flush();
  }

  /**
   * Read the current anchor state from Sui.
   */
  async anchorState(): Promise<AnchorState> {
    return readAnchor(this.suiClient, this.anchorId);
  }

  /**
   * Resume a trace for read-only inspection.
   * No signer needed. Returns state, tail(n), and verify().
   */
  static async resume(opts: MemTraceResumeOptions): Promise<ResumeResult> {
    const suiClient = new SuiClient({ url: getFullnodeUrl(opts.suiNetwork) });
    const walrusCfg: WalrusConfig = {
      publisherUrl: opts.walrus.publisherUrl ?? "https://publisher.walrus-testnet.walrus.space",
      aggregatorUrl: opts.walrus.aggregatorUrl,
      epochs: opts.walrus.epochs ?? 15,
    };
    return resumeTrace(suiClient, walrusCfg, opts.anchorId);
  }
}

export const version = "0.1.0";
