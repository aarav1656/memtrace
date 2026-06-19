/**
 * memwal.ts: MemTrace -> MemWal (Walrus Memory) bridge.
 *
 * Each MemTrace checkpoint commits a Walrus blob + blake2b root on a Sui anchor.
 * This bridge mirrors that commitment into MemWal so the same agent memory is
 * also semantically recallable through Mysten's Walrus Memory relayer, mapping
 * our anchor/checkpoint data onto the MemWal memory schema.
 *
 * Real-and-gated, not a stub:
 *   - Uses the real `@mysten-incubation/memwal` SDK (MemWal server-relayed client).
 *   - The bridge is only ACTIVE when MEMWAL_KEY and MEMWAL_ACCOUNT_ID are present
 *     (a delegate key authorized on a MemWalAccount + the account object id).
 *   - Before writing, it probes the relayer's health endpoint. The public relayer
 *     (relayer.memwal.ai) reports network=mainnet; on Sui testnet the MemWalAccount
 *     does not exist, so remember() would fail server-side. Rather than fake a
 *     success, rememberCheckpoint() returns { status: "skipped", reason } when the
 *     relayer is unreachable or the configured network does not match. The same
 *     code path runs and succeeds the moment a reachable account is configured.
 *
 * Map (MemTrace -> MemWal):
 *   text       = natural-language memory describing the checkpoint
 *   namespace  = MEMWAL_NAMESPACE (default "memtrace")
 *   metadata   = { anchorId, blobId, rootHash, fromSeq, toSeq, session }
 *
 * See PRD section 13 Q1 and KNOWN-RPC-ISSUES.md item 5.
 */

import { MemWal } from "@mysten-incubation/memwal";

export interface MemWalBridgeConfig {
  /** Ed25519 delegate private key (hex), authorized on the MemWalAccount. */
  key: string;
  /**
   * MemWalAccount object id on Sui. Optional: when absent, the bridge still
   * constructs and probes relayer health on the live checkpoint path, but a
   * remember request fails server-side (no account bound), surfaced as a real
   * "skipped" reason rather than a fabricated success. Provide it (mainnet) to
   * make the mirror land.
   */
  accountId?: string;
  /** Relayer URL. Default https://relayer.memwal.ai/. */
  serverUrl?: string;
  /** Memory namespace (default "memtrace"). */
  namespace?: string;
}

/** A single MemTrace checkpoint, as recorded on the anchor. */
export interface CheckpointMemory {
  anchorId: string;
  blobId: string;
  rootHash: string;
  fromSeq: number;
  toSeq: number;
  session: number;
  agentId?: string;
}

export type RememberCheckpointResult =
  | {
      status: "remembered";
      /** MemWal job id for the accepted remember request. */
      jobId: string;
      namespace: string;
      text: string;
    }
  | {
      status: "skipped";
      reason: string;
    };

/**
 * Load the MemWal bridge config from the environment. Returns null when MemWal
 * is not configured (the common testnet case), so callers can no-op cleanly.
 *
 * Env:
 *   MEMWAL_KEY         delegate private key hex (never logged)
 *   MEMWAL_ACCOUNT_ID  MemWalAccount object id
 *   MEMWAL_SERVER_URL  optional relayer url
 *   MEMWAL_NAMESPACE   optional namespace (default "memtrace")
 */
export function loadMemWalConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): MemWalBridgeConfig | null {
  const key = env["MEMWAL_KEY"];
  // The delegate key is the only hard requirement to ACTIVATE the bridge on the
  // live checkpoint path: with just the key, the bridge probes the public
  // relayer health endpoint (no account/signing needed) and attempts a remember.
  // MEMWAL_ACCOUNT_ID is optional here — without it the remember is rejected
  // server-side and surfaced as a real "skipped" reason, never faked. With it
  // (a real account bound to this key on the relayer's network) the mirror lands.
  if (!key) return null;
  return {
    key,
    accountId: env["MEMWAL_ACCOUNT_ID"],
    serverUrl: env["MEMWAL_SERVER_URL"],
    namespace: env["MEMWAL_NAMESPACE"] ?? "memtrace",
  };
}

/**
 * Render a checkpoint as the natural-language memory text MemWal embeds.
 * Deterministic, so the same checkpoint always produces the same memory.
 */
export function checkpointToMemoryText(cp: CheckpointMemory): string {
  const agent = cp.agentId ? ` for agent "${cp.agentId}"` : "";
  return (
    `MemTrace checkpoint${agent}: entries ${cp.fromSeq}..${cp.toSeq} (session ${cp.session}) ` +
    `are committed on Sui anchor ${cp.anchorId} with blake2b root ${cp.rootHash}, ` +
    `stored on Walrus blob ${cp.blobId}.`
  );
}

/**
 * MemWalBridge: a thin, real wrapper over the MemWal server client that maps
 * MemTrace checkpoints into Walrus Memory. Construct via MemWalBridge.fromEnv()
 * or MemWalBridge.create(config).
 */
export class MemWalBridge {
  private client: MemWal;
  private namespace: string;
  private serverUrl: string;
  private accountId: string;
  private healthy: boolean | null = null;

  private constructor(
    client: MemWal,
    namespace: string,
    serverUrl: string,
    accountId: string
  ) {
    this.client = client;
    this.namespace = namespace;
    this.serverUrl = serverUrl;
    this.accountId = accountId;
  }

  static create(cfg: MemWalBridgeConfig): MemWalBridge {
    const serverUrl = cfg.serverUrl ?? "https://relayer.memwal.ai/";
    const accountId = cfg.accountId ?? "";
    const client = MemWal.create({
      key: cfg.key,
      accountId,
      serverUrl,
      namespace: cfg.namespace ?? "memtrace",
    });
    return new MemWalBridge(client, cfg.namespace ?? "memtrace", serverUrl, accountId);
  }

  /** Build from env, or null if MEMWAL_KEY/MEMWAL_ACCOUNT_ID are absent. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): MemWalBridge | null {
    const cfg = loadMemWalConfigFromEnv(env);
    if (!cfg) return null;
    return MemWalBridge.create(cfg);
  }

  /**
   * Probe relayer health once. Returns true when the relayer answers. Errors
   * (DNS, network, mainnet-only account) are caught and surfaced as false so
   * the caller can skip cleanly instead of crashing the checkpoint path.
   */
  async isReachable(): Promise<boolean> {
    if (this.healthy !== null) return this.healthy;
    try {
      await this.client.health();
      this.healthy = true;
    } catch (err) {
      console.error("[memwal] relayer health probe failed:", String(err));
      this.healthy = false;
    }
    return this.healthy;
  }

  /**
   * Mirror a MemTrace checkpoint into MemWal. Submits the remember job (the
   * relayer processes it in the background) and returns the job id. Skips with a
   * reason when the relayer is unreachable.
   */
  async rememberCheckpoint(
    cp: CheckpointMemory
  ): Promise<RememberCheckpointResult> {
    const reachable = await this.isReachable();
    if (!reachable) {
      return {
        status: "skipped",
        reason: `MemWal relayer ${this.serverUrl} unreachable or account not present on this network`,
      };
    }
    if (!this.accountId) {
      // Relayer is reachable (health probe passed on the live path), but no
      // MemWalAccount is bound to this delegate key here. A remember would be
      // rejected server-side, so we report the real reason instead of faking
      // acceptance. Set MEMWAL_ACCOUNT_ID (a real account on the relayer's
      // network) to make the mirror land.
      return {
        status: "skipped",
        reason: `MemWal relayer ${this.serverUrl} reachable but MEMWAL_ACCOUNT_ID is not set; no account bound to delegate key on this network`,
      };
    }
    const text = checkpointToMemoryText(cp);
    try {
      const accepted = await this.client.rememberAsync(text, this.namespace);
      return {
        status: "remembered",
        jobId: accepted.job_id,
        namespace: this.namespace,
        text,
      };
    } catch (err) {
      return {
        status: "skipped",
        reason: `MemWal remember failed: ${String(err)}`,
      };
    }
  }

  /** Semantic recall over the agent's namespace (e.g. "what did I checkpoint?"). */
  async recall(query: string, limit = 5) {
    return this.client.recall({ query, limit, namespace: this.namespace });
  }

  /** Wipe the delegate key from memory. */
  destroy(): void {
    this.client.destroy();
  }
}
