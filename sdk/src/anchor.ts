/**
 * anchor.ts: Sui on-chain anchor interactions for MemTrace.
 *
 * Wraps @mysten/sui to:
 * - Submit checkpoint transactions against the deployed memtrace::trace package
 * - Read TraceAnchor object state
 * - Query Checkpoint events
 *
 * Transaction patterns follow the proven Leash relay patterns
 * (provenant/relay/src/relay.ts and memtrace.ts).
 */

import { SuiClient, getFullnodeUrl } from "@mysten/sui/client";
import { Transaction } from "@mysten/sui/transactions";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";

const SUI_CLOCK = "0x6";
const RETRY_ATTEMPTS = 5;
const RETRY_BASE_MS = 1000;

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface AnchorConfig {
  network: "testnet" | "mainnet";
  packageId: string;
  anchorId: string;
  capId: string;
  signer: Ed25519Keypair;
}

export interface AnchorState {
  anchorId: string;
  agentId: string;
  entryCount: number;
  rootHash: string; // hex string
  latestBlobId: string;
  sessionCount: number;
  createdMs: number;
}

export interface CheckpointEvent {
  anchorId: string;
  blobId: string;
  fromSeq: number;
  toSeq: number;
  rootHash: string; // hex string
  session: number;
  ts: number;
}

/**
 * Read the current state of a TraceAnchor shared object.
 * Retries to handle Sui testnet indexer lag (KNOWN-RPC-ISSUES.md #1).
 */
export async function readAnchor(
  client: SuiClient,
  anchorId: string
): Promise<AnchorState> {
  for (let attempt = 0; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      const obj = await client.getObject({
        id: anchorId,
        options: { showContent: true },
      });

      // Permanent errors (object never existed / deleted) must fail fast:
      // retrying burns ~32s and overruns MCP client timeouts (AUDIT-ROUND-2 F10/F13).
      const errCode = (obj as { error?: { code?: string } }).error?.code;
      if (errCode === "notExists" || errCode === "deleted") {
        const e = new Error(`[anchor] anchor ${anchorId} does not exist on this network (${errCode})`);
        (e as Error & { permanent?: boolean }).permanent = true;
        throw e;
      }

      const content = obj.data?.content;
      if (!content || content.dataType !== "moveObject") {
        const e = new Error(`[anchor] object ${anchorId} is not a TraceAnchor (no move content)`);
        (e as Error & { permanent?: boolean }).permanent = true;
        throw e;
      }

      const f = content.fields as Record<string, unknown>;

      // root_hash is stored as vector<u8> on-chain, returned as array of numbers
      const rootHashBytes = f["root_hash"];
      let rootHashHex = "";
      if (Array.isArray(rootHashBytes) && rootHashBytes.length > 0) {
        rootHashHex = Buffer.from(rootHashBytes as number[]).toString("hex");
      }

      return {
        anchorId,
        agentId: String(f["agent_id"]),
        entryCount: Number(f["entry_count"]),
        rootHash: rootHashHex,
        latestBlobId: String(f["latest_blob_id"]),
        sessionCount: Number(f["session_count"]),
        createdMs: Number(f["created_ms"]),
      };
    } catch (err) {
      if ((err as Error & { permanent?: boolean }).permanent) {
        console.error("[anchor] readAnchor permanent failure, not retrying:", err);
        throw err;
      }
      if (attempt === RETRY_ATTEMPTS) {
        console.error("[anchor] readAnchor failed after retries:", err);
        throw err;
      }
      const backoff = RETRY_BASE_MS * Math.pow(2, attempt);
      console.error(
        `[anchor] readAnchor attempt ${attempt + 1} failed, retrying in ${backoff}ms:`,
        err
      );
      await sleep(backoff);
    }
  }
  throw new Error("[anchor] readAnchor: exhausted retries");
}

/**
 * Submit a checkpoint transaction to the deployed memtrace::trace package.
 *
 * Idempotent by design: if the anchor's entry_count already equals to_seq,
 * the Move contract will still accept it (to_seq >= entry_count passes).
 * If to_seq < current entry_count the contract will abort with ERewind
 * which we surface as an error.
 *
 * blobId: base64url string (Walrus blob ID)
 * fromSeq: first seq in this segment (inclusive)
 * toSeq: exclusive upper bound; equals last_seq_in_segment + 1. anchor.entry_count
 *        is set to this value, which becomes the next seq to be assigned after resume.
 * rootHash: hex string of blake2b-256 of last entry in segment (32 bytes)
 *
 * Returns the transaction digest.
 */
export async function submitCheckpoint(
  cfg: AnchorConfig,
  client: SuiClient,
  blobId: string,
  fromSeq: number,
  toSeq: number,
  rootHashHex: string
): Promise<string> {
  // Convert rootHash hex to bytes array
  const rootHashBytes = Array.from(Buffer.from(rootHashHex, "hex"));

  for (let attempt = 0; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      const tx = new Transaction();
      tx.moveCall({
        target: `${cfg.packageId}::trace::checkpoint`,
        arguments: [
          tx.object(cfg.anchorId),
          tx.object(cfg.capId),
          tx.pure.string(blobId),
          tx.pure.u64(fromSeq),
          tx.pure.u64(toSeq),
          tx.pure.vector("u8", rootHashBytes),
          tx.object(SUI_CLOCK),
        ],
      });

      const result = await client.signAndExecuteTransaction({
        signer: cfg.signer,
        transaction: tx,
        options: { showEffects: true, showEvents: true },
      });

      if (result.effects?.status?.status !== "success") {
        throw new Error(
          `[anchor] checkpoint tx failed: ${JSON.stringify(result.effects?.status)}`
        );
      }

      console.log(
        `[anchor] checkpoint tx digest=${result.digest} blob=${blobId} to_seq=${toSeq}`
      );
      return result.digest;
    } catch (err) {
      const msg = String(err);
      // ERewind: to_seq is less than current entry_count, don't retry
      if (msg.includes("ERewind") || msg.includes("MoveAbort") && msg.includes(", 1)")) {
        console.error("[anchor] checkpoint aborted: to_seq would rewind the anchor");
        throw err;
      }
      if (attempt === RETRY_ATTEMPTS) {
        console.error("[anchor] submitCheckpoint failed after retries:", err);
        throw err;
      }
      const backoff = RETRY_BASE_MS * Math.pow(2, attempt);
      console.error(
        `[anchor] submitCheckpoint attempt ${attempt + 1} failed, retrying in ${backoff}ms:`,
        err
      );
      await sleep(backoff);
    }
  }
  throw new Error("[anchor] submitCheckpoint: exhausted retries");
}

/**
 * Submit a start_session transaction to bump the anchor's session_count.
 * Returns the transaction digest.
 */
export async function submitStartSession(
  cfg: AnchorConfig,
  client: SuiClient
): Promise<string> {
  const tx = new Transaction();
  tx.moveCall({
    target: `${cfg.packageId}::trace::start_session`,
    arguments: [
      tx.object(cfg.anchorId),
      tx.object(cfg.capId),
      tx.object(SUI_CLOCK),
    ],
  });

  const result = await client.signAndExecuteTransaction({
    signer: cfg.signer,
    transaction: tx,
    options: { showEffects: true },
  });

  if (result.effects?.status?.status !== "success") {
    throw new Error(
      `[anchor] start_session tx failed: ${JSON.stringify(result.effects?.status)}`
    );
  }
  console.log(`[anchor] start_session digest=${result.digest}`);
  return result.digest;
}

/**
 * Query Checkpoint events for a given anchor ID.
 *
 * Queries in DESCENDING order (newest first). The package has many thousands of
 * Checkpoint events from long-running feeders; a recently-created anchor's event
 * is among the newest, so an ascending+limited scan would never reach it. We
 * over-fetch (limit) newest-first, filter to this anchor, then return ascending
 * by ts so callers see a chronological segment list.
 */
export async function queryCheckpointEvents(
  client: SuiClient,
  packageId: string,
  anchorId: string,
  limit = 200
): Promise<CheckpointEvent[]> {
  const events = await client.queryEvents({
    query: {
      MoveEventType: `${packageId}::trace::Checkpoint`,
    },
    limit,
    order: "descending",
  });

  const result: CheckpointEvent[] = [];
  for (const ev of events.data) {
    const fields = ev.parsedJson as Record<string, unknown>;
    // Filter by anchor_id; normalize the 0x prefix on both sides (the RPC
    // returns parsedJson IDs with the 0x prefix, callers may pass either).
    const norm = (s: string) => s.toLowerCase().replace(/^0x/, "");
    const evAnchorId = String(fields["anchor_id"]);
    if (norm(evAnchorId) !== norm(anchorId)) continue;

    const rootHashBytes = fields["root_hash"];
    let rootHashHex = "";
    if (Array.isArray(rootHashBytes)) {
      rootHashHex = Buffer.from(rootHashBytes as number[]).toString("hex");
    }

    result.push({
      anchorId: evAnchorId,
      blobId: String(fields["blob_id"]),
      fromSeq: Number(fields["from_seq"]),
      toSeq: Number(fields["to_seq"]),
      rootHash: rootHashHex,
      session: Number(fields["session"]),
      ts: Number(fields["ts"]),
    });
  }
  // Return chronological (ascending) regardless of the descending RPC scan.
  result.sort((a, b) => a.ts - b.ts || a.fromSeq - b.fromSeq);
  return result;
}

/**
 * Query ALL Checkpoint events for a given package (no anchor filter).
 * Used by the agents/leaderboard command to discover all active anchors.
 * Bounded by limit (max events returned).
 */
export async function queryAllCheckpointEvents(
  client: SuiClient,
  packageId: string,
  limit = 500
): Promise<CheckpointEvent[]> {
  const events = await client.queryEvents({
    query: {
      MoveEventType: `${packageId}::trace::Checkpoint`,
    },
    limit,
    order: "descending",
  });

  const result: CheckpointEvent[] = [];
  for (const ev of events.data) {
    const fields = ev.parsedJson as Record<string, unknown>;
    const evAnchorId = String(fields["anchor_id"]);

    const rootHashBytes = fields["root_hash"];
    let rootHashHex = "";
    if (Array.isArray(rootHashBytes)) {
      rootHashHex = Buffer.from(rootHashBytes as number[]).toString("hex");
    }

    result.push({
      anchorId: evAnchorId,
      blobId: String(fields["blob_id"]),
      fromSeq: Number(fields["from_seq"]),
      toSeq: Number(fields["to_seq"]),
      rootHash: rootHashHex,
      session: Number(fields["session"]),
      ts: Number(fields["ts"]),
    });
  }
  return result;
}

/**
 * Create a SuiClient for the given network.
 */
export function makeSuiClient(network: "testnet" | "mainnet"): SuiClient {
  return new SuiClient({ url: getFullnodeUrl(network) });
}
