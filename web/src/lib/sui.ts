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
 * Accepts an optional anchorId override (defaults to ANCHOR_ID from constants).
 * Retries on "not found" for up to 10s (testnet indexer lag).
 */
export async function readAnchorState(anchorIdOverride?: string): Promise<AnchorState> {
  const targetId = anchorIdOverride ?? ANCHOR_ID;

  for (let attempt = 0; attempt <= 5; attempt++) {
    try {
      const result = (await rpc("sui_getObject", [
        targetId,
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
        anchorId: targetId,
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
 * Query Checkpoint events for a given anchor.
 * Bounded to MAX_EVENTS_PAGE to avoid unbounded scans (PRD 4.6 / CLAUDE.md).
 *
 * NOTE: suix_queryEvents 4th param is descending_order (boolean), not a string.
 * false = ascending (oldest first). See KNOWN-RPC-ISSUES.md item 10.
 */
export async function queryCheckpointEvents(
  anchorIdOverride?: string,
  limit = MAX_EVENTS_PAGE
): Promise<CheckpointEvent[]> {
  const targetAnchor = anchorIdOverride ?? ANCHOR_ID;

  const result = (await rpc("suix_queryEvents", [
    { MoveEventType: `${PACKAGE_ID}::trace::Checkpoint` },
    null,
    limit,
    false, // false = ascending order (not the string "ascending"), KNOWN-RPC-ISSUES.md #10
  ])) as { data?: Array<{ parsedJson?: Record<string, unknown> }> };

  if (!result?.data) return [];

  const events: CheckpointEvent[] = [];
  for (const ev of result.data) {
    const fields = ev.parsedJson;
    if (!fields) continue;

    // Filter by anchor_id
    const evAnchorId = String(fields["anchor_id"]);
    const normalizedEvent = evAnchorId.replace(/^0x/, "").toLowerCase();
    const normalizedAnchor = targetAnchor.replace(/^0x/, "").toLowerCase();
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

/**
 * Discover all anchors by querying Checkpoint events (all of them),
 * then grouping by anchor_id.
 * Bounded to maxPages * MAX_EVENTS_PAGE entries.
 */
export interface AnchorSummary {
  anchorId: string;
  checkpointCount: number;
  latestCheckpointTs: number;
  firstCheckpointTs: number;
}

export async function discoverAnchors(maxPages = 10): Promise<AnchorSummary[]> {
  const pageSize = MAX_EVENTS_PAGE;
  let cursor: unknown = null;
  let hasNext = true;
  let page = 0;

  const byAnchor = new Map<string, { count: number; latest: number; first: number }>();

  while (hasNext && page < maxPages) {
    const result = (await rpc("suix_queryEvents", [
      { MoveEventType: `${PACKAGE_ID}::trace::Checkpoint` },
      cursor,
      pageSize,
      false,
    ])) as {
      data?: Array<{ parsedJson?: Record<string, unknown> }>;
      nextCursor?: unknown;
      hasNextPage?: boolean;
    };

    if (!result?.data || result.data.length === 0) break;

    for (const ev of result.data) {
      const fields = ev.parsedJson;
      if (!fields) continue;
      const anchorId = String(fields["anchor_id"]);
      const ts = Number(fields["ts"]);
      const existing = byAnchor.get(anchorId);
      if (existing) {
        existing.count++;
        if (ts > existing.latest) existing.latest = ts;
        if (ts < existing.first) existing.first = ts;
      } else {
        byAnchor.set(anchorId, { count: 1, latest: ts, first: ts });
      }
    }

    hasNext = result.hasNextPage ?? false;
    cursor = result.nextCursor ?? null;
    page++;
  }

  return Array.from(byAnchor.entries()).map(([anchorId, v]) => ({
    anchorId,
    checkpointCount: v.count,
    latestCheckpointTs: v.latest,
    firstCheckpointTs: v.first,
  }));
}

/**
 * Verify a single anchor's chain integrity client-side.
 * Fetches the latest blob and recomputes the chain.
 * Returns ok or badSeq/reason.
 */
export interface VerifyResult {
  ok: boolean;
  checkedCount: number;
  elapsed: number;
  badSeq?: number;
  reason?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
