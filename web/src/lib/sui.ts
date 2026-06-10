/**
 * sui.ts: Public Sui RPC reads for the web replay page.
 * Read-only, no wallet, no signing.
 * Retries to handle testnet indexer lag (KNOWN-RPC-ISSUES.md #1).
 */

import { ANCHOR_ID, PACKAGE_ID, SUI_RPC, MAX_EVENTS_PAGE } from "./constants";

export interface AnchorState {
  anchorId: string;
  agentId: string;
  entryCount: number;
  rootHash: string;
  latestBlobId: string;
  sessionCount: number;
  createdMs: number;
}

export interface CheckpointEvent {
  blobId: string;
  fromSeq: number;
  toSeq: number;
  rootHash: string;
  session: number;
  ts: number;
}

async function rpc(method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(SUI_RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) {
    throw new Error(`[sui] RPC HTTP ${res.status}`);
  }
  const json = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (json.error) {
    throw new Error(`[sui] RPC error: ${json.error.message}`);
  }
  return json.result;
}

/**
 * Read the live anchor state from Sui.
 * Retries on "not found" for up to 10s (testnet indexer lag).
 */
export async function readAnchorState(): Promise<AnchorState> {
  for (let attempt = 0; attempt <= 5; attempt++) {
    try {
      const result = (await rpc("sui_getObject", [
        ANCHOR_ID,
        { showContent: true },
      ])) as {
        data?: {
          content?: {
            dataType: string;
            fields?: Record<string, unknown>;
          };
        };
      };

      const content = result?.data?.content;
      if (!content || content.dataType !== "moveObject" || !content.fields) {
        if (attempt < 5) {
          await sleep(2000);
          continue;
        }
        throw new Error("[sui] anchor object has no move content");
      }

      const f = content.fields;
      const rootHashBytes = f["root_hash"];
      let rootHashHex = "";
      if (Array.isArray(rootHashBytes) && rootHashBytes.length > 0) {
        rootHashHex = (rootHashBytes as number[])
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
      }

      return {
        anchorId: ANCHOR_ID,
        agentId: String(f["agent_id"]),
        entryCount: Number(f["entry_count"]),
        rootHash: rootHashHex,
        latestBlobId: String(f["latest_blob_id"]),
        sessionCount: Number(f["session_count"]),
        createdMs: Number(f["created_ms"]),
      };
    } catch (err) {
      if (attempt === 5) {
        console.error("[sui] readAnchorState failed after retries:", err);
        throw err;
      }
      console.error(`[sui] readAnchorState attempt ${attempt + 1} failed:`, err);
      await sleep(2000 * Math.pow(2, attempt));
    }
  }
  throw new Error("[sui] readAnchorState: exhausted retries");
}

/**
 * Query Checkpoint events for the anchor.
 * Bounded to MAX_EVENTS_PAGE to avoid unbounded scans (PRD 4.6 / CLAUDE.md).
 *
 * NOTE: suix_queryEvents 4th param is descending_order (boolean), not a string.
 * false = ascending (oldest first). See KNOWN-RPC-ISSUES.md.
 */
export async function queryCheckpointEvents(
  limit = MAX_EVENTS_PAGE
): Promise<CheckpointEvent[]> {
  const result = (await rpc("suix_queryEvents", [
    { MoveEventType: `${PACKAGE_ID}::trace::Checkpoint` },
    null,
    limit,
    false, // false = ascending order (not the string "ascending")
  ])) as { data?: Array<{ parsedJson?: Record<string, unknown> }> };

  if (!result?.data) return [];

  const events: CheckpointEvent[] = [];
  for (const ev of result.data) {
    const fields = ev.parsedJson;
    if (!fields) continue;

    // Filter by anchor_id (events return full 0x-prefixed ID)
    const evAnchorId = String(fields["anchor_id"]);
    const normalizedEvent = evAnchorId.replace(/^0x/, "").toLowerCase();
    const normalizedAnchor = ANCHOR_ID.replace(/^0x/, "").toLowerCase();
    if (normalizedEvent !== normalizedAnchor) continue;

    const rootHashBytes = fields["root_hash"];
    let rootHashHex = "";
    if (Array.isArray(rootHashBytes)) {
      rootHashHex = (rootHashBytes as number[])
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }

    events.push({
      blobId: String(fields["blob_id"]),
      fromSeq: Number(fields["from_seq"]),
      toSeq: Number(fields["to_seq"]),
      rootHash: rootHashHex,
      session: Number(fields["session"]),
      ts: Number(fields["ts"]),
    });
  }
  return events;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
