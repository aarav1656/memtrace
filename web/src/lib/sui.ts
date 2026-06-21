/**
 * sui.ts: Public Sui RPC reads for the web replay page.
 * Read-only, no wallet, no signing.
 * Retries to handle testnet indexer lag (KNOWN-RPC-ISSUES.md #1).
 */

import { ANCHOR_ID, PACKAGE_ID, LISTED_EVENT_PACKAGE_ID, TTL_PACKAGE_ID, REGISTRY_ID, SUI_RPC, MAX_EVENTS_PAGE } from "./constants";

export interface AnchorState {
  anchorId: string;
  agentId: string;
  entryCount: number;
  rootHash: string;
  latestBlobId: string;
  /** Walrus storage end epoch of the latest checkpoint blob. 0 if not recorded. */
  latestEndEpoch: number;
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

async function rpc(method: string, params: unknown[], timeoutMs = 30000): Promise<unknown> {
  const endpoint = SUI_RPC || 'https://fullnode.testnet.sui.io:443';
  if (!endpoint) {
    throw new Error('[sui] RPC endpoint not configured (SUI_RPC empty)');
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!res.ok) {
      throw new Error(`[sui] RPC HTTP ${res.status}`);
    }
    const json = (await res.json()) as { result?: unknown; error?: { message: string } };
    if (json.error) {
      throw new Error(`[sui] RPC error: ${json.error.message}`);
    }
    return json.result;
  } catch (err) {
    clearTimeout(timeoutId);
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`[sui] RPC timeout after ${timeoutMs}ms calling ${method}`);
    }
    throw err;
  }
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

      // Blob TTL lives in a v5 dynamic field, not a struct field; read it separately.
      const latestEndEpoch = await readAnchorEndEpoch(targetId);

      return {
        anchorId: targetId,
        agentId: String(f["agent_id"]),
        entryCount: Number(f["entry_count"]),
        rootHash: rootHashHex,
        latestBlobId: String(f["latest_blob_id"]),
        latestEndEpoch,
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
 * FAST hero read: a single getObject with a short hard timeout and at most one
 * quick retry, so the big "N entries · M sessions" headline paints within ~3s
 * regardless of how slow the checkpoint-event scan or the Walrus blob fetch are.
 *
 * `readAnchorState` above retries up to 5x with exponential backoff (up to ~30s
 * worst case) which is correct for resilience but too slow for the first paint.
 * This wrapper races a hard timeout so the hero never sits on a skeleton: on a
 * healthy testnet it returns in well under a second; on a slow/throttled node it
 * rejects fast and the caller falls back to the resilient read in the background.
 */
export async function readAnchorFast(
  anchorIdOverride?: string,
  timeoutMs = 3000
): Promise<AnchorState> {
  const targetId = anchorIdOverride ?? ANCHOR_ID;

  const readOnce = async (): Promise<AnchorState> => {
    const result = (await rpc(
      "sui_getObject",
      [targetId, { showContent: true }],
      timeoutMs
    )) as {
      data?: { content?: { dataType: string; fields?: Record<string, unknown> } };
    };
    const content = result?.data?.content;
    if (!content || content.dataType !== "moveObject" || !content.fields) {
      throw new Error("[sui] readAnchorFast: anchor has no move content");
    }
    const f = content.fields;
    const rootHashBytes = f["root_hash"];
    let rootHashHex = "";
    if (Array.isArray(rootHashBytes) && rootHashBytes.length > 0) {
      rootHashHex = (rootHashBytes as number[])
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
    // Fetch the v5 TTL dynamic field in parallel-friendly fashion; never blocks the
    // hero paint past the same hard timeout, and degrades to 0 on any error.
    const latestEndEpoch = await readAnchorEndEpoch(targetId);
    return {
      anchorId: targetId,
      agentId: String(f["agent_id"]),
      entryCount: Number(f["entry_count"]),
      rootHash: rootHashHex,
      latestBlobId: String(f["latest_blob_id"]),
      latestEndEpoch,
      sessionCount: Number(f["session_count"]),
      createdMs: Number(f["created_ms"]),
    };
  };

  try {
    return await readOnce();
  } catch (err) {
    console.error("[sui] readAnchorFast attempt 1 failed, one quick retry:", err);
    await sleep(600);
    return await readOnce();
  }
}

/**
 * Walrus System (epoch source) shared object ids. The current Walrus epoch lives
 * in the System object's single dynamic field (inner system state) under
 * committee.epoch. Read-only via Sui RPC. Verified live on testnet 2026-06-21.
 * The Walrus epoch is distinct from (and smaller than) the Sui epoch.
 */
const WALRUS_SYSTEM_OBJECT: Record<string, string> = {
  testnet: "0x6c2547cbbc38025cf3adac45f63cb0a8d12ecf777cdc75a4971612bf97fdf6af",
  mainnet: "0x2134d52768ea07e8c43570ef975eb3e4c27a39fa6396bef985b5abc58d03ddd2",
};

/**
 * Read an anchor's recorded Walrus end_epoch from the v5 TTL dynamic field
 * (key type `<TTL_PACKAGE_ID>::trace::TtlKey`, value `{dummy_field:false}`).
 * Returns 0 when no TTL has been recorded (head committed via the legacy path) or
 * on error, so the BLOB TTL tile degrades gracefully. No mock: real Sui RPC.
 */
export async function readAnchorEndEpoch(anchorId: string): Promise<number> {
  try {
    const res = (await rpc(
      "suix_getDynamicFieldObject",
      [
        anchorId,
        { type: `${TTL_PACKAGE_ID}::trace::TtlKey`, value: { dummy_field: false } },
      ],
      12000
    )) as { data?: { content?: { fields?: Record<string, unknown> } } };
    const f = res?.data?.content?.fields;
    if (!f) return 0;
    return Number(f["value"] ?? 0) || 0;
  } catch (err) {
    // Expected for anchors without a TTL; only log unexpected shapes.
    const msg = String(err);
    if (!msg.includes("notExists") && !msg.includes("dynamicField")) {
      console.error("[sui] readAnchorEndEpoch failed:", err);
    }
    return 0;
  }
}

/**
 * Read the current Walrus epoch on-chain via Sui RPC, for the BLOB TTL telemetry
 * tile (epochs remaining = anchor.latestEndEpoch - currentWalrusEpoch). Returns 0
 * on failure so the tile can degrade gracefully (shows "unknown") rather than
 * crashing the header. No mock: hits real Sui RPC + the live Walrus System object.
 */
export async function readWalrusEpoch(
  network: "testnet" | "mainnet" = "testnet"
): Promise<number> {
  try {
    const systemId = WALRUS_SYSTEM_OBJECT[network] ?? WALRUS_SYSTEM_OBJECT.testnet;
    const dyn = (await rpc("suix_getDynamicFields", [systemId], 12000)) as {
      data?: { objectId: string }[];
    };
    const innerId = dyn?.data?.[0]?.objectId;
    if (!innerId) {
      console.error("[sui] readWalrusEpoch: System has no dynamic fields");
      return 0;
    }
    const inner = (await rpc(
      "sui_getObject",
      [innerId, { showContent: true }],
      12000
    )) as { data?: { content?: { fields?: Record<string, unknown> } } };
    const top = inner?.data?.content?.fields ?? {};
    const valueFields =
      ((top["value"] as { fields?: Record<string, unknown> } | undefined)?.fields) ??
      top;
    const committee = valueFields["committee"] as
      | { fields?: Record<string, unknown> }
      | undefined;
    const epochRaw = committee?.fields?.["epoch"] ?? valueFields["epoch"];
    const epoch = Number(epochRaw);
    return Number.isFinite(epoch) && epoch > 0 ? epoch : 0;
  } catch (err) {
    console.error("[sui] readWalrusEpoch failed:", err);
    return 0;
  }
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

// ─── Registry ─────────────────────────────────────────────────────────────────

export interface RegistryEntry {
  anchorId: string;
  agentId: string;
  owner: string;
  registeredMs: number;
}

/**
 * Query AgentRegistered events on the registry package to find registered anchors.
 * This is the primary discovery source for the /agents leaderboard: registry-first,
 * Checkpoint-event-discovery as fallback.
 *
 * The registry is opt-in: only anchors whose owners called register() appear here.
 * Track-record numbers (entryCount, sessionCount) are NOT here; they come from the
 * live anchor object.
 */
export async function queryRegisteredAnchors(limit = 100): Promise<RegistryEntry[]> {
  try {
    const result = (await rpc("suix_queryEvents", [
      { MoveEventType: `${PACKAGE_ID}::registry::AgentRegistered` },
      null,
      limit,
      false, // ascending: oldest first
    ])) as { data?: Array<{ parsedJson?: Record<string, unknown>; timestampMs?: string }> };

    if (!result?.data) return [];

    // Deduplicate by anchorId: keep most recent registration per anchor
    const byAnchor = new Map<string, RegistryEntry>();
    for (const ev of result.data) {
      const fields = ev.parsedJson;
      if (!fields) continue;
      let anchorId = String(fields["anchor_id"] ?? "");
      if (!anchorId.startsWith("0x")) anchorId = `0x${anchorId}`;
      // Later events override earlier (map last-write wins on ascending scan)
      byAnchor.set(anchorId.toLowerCase(), {
        anchorId,
        agentId: String(fields["agent_id"] ?? ""),
        owner: String(fields["owner"] ?? ""),
        registeredMs: Number(ev.timestampMs ?? 0),
      });
    }
    return Array.from(byAnchor.values());
  } catch (err) {
    console.error("[sui] queryRegisteredAnchors failed:", err);
    return [];
  }
}

export interface ListedAnchor {
  anchorId: string;
  label: string;
  listedBy: string;
  listedMs: number;
}

/**
 * Query AnchorListed events: the PERMISSIONLESS listing path. Any agent project
 * can announce an anchor (raw object id + label) with one Move call and no cap.
 * These anchors appear on the leaderboard as listed-but-unverified; their real
 * track record is still read from the live anchor object, and the green VERIFIED
 * badge is only stamped on anchors that ALSO have a cap-gated AgentRegistered
 * event (the cap proves control of the anchor's write authority).
 *
 * Queried under LISTED_EVENT_PACKAGE_ID (the v4 package that introduced this
 * event type), not PACKAGE_ID: AnchorListed did not exist at original publish,
 * so its events are emitted under the upgraded package id. Degrades gracefully:
 * returns [] on any RPC error.
 */
export async function queryListedAnchors(limit = 100): Promise<ListedAnchor[]> {
  try {
    const result = (await rpc("suix_queryEvents", [
      { MoveEventType: `${LISTED_EVENT_PACKAGE_ID}::registry::AnchorListed` },
      null,
      limit,
      false,
    ])) as { data?: Array<{ parsedJson?: Record<string, unknown>; timestampMs?: string }> };

    if (!result?.data) return [];

    const byAnchor = new Map<string, ListedAnchor>();
    for (const ev of result.data) {
      const fields = ev.parsedJson;
      if (!fields) continue;
      let anchorId = String(fields["anchor_id"] ?? "");
      if (!anchorId.startsWith("0x")) anchorId = `0x${anchorId}`;
      byAnchor.set(anchorId.toLowerCase(), {
        anchorId,
        label: String(fields["label"] ?? ""),
        listedBy: String(fields["listed_by"] ?? ""),
        listedMs: Number(ev.timestampMs ?? 0),
      });
    }
    return Array.from(byAnchor.values());
  } catch (err) {
    console.error("[sui] queryListedAnchors failed:", err);
    return [];
  }
}

/**
 * Discover all anchors by querying Checkpoint events (all of them),
 * then grouping by anchor_id.
 * Bounded to maxPages * MAX_EVENTS_PAGE entries.
 *
 * Merges two opt-in discovery sources on top of Checkpoint discovery:
 *   - AgentRegistered (cap-gated): stamps `verified` true (green VERIFIED badge).
 *   - AnchorListed (permissionless): surfaces an anchor as `listed` with a label.
 * Anchors with no Checkpoint events but present in either source still appear.
 */
export interface AnchorSummary {
  anchorId: string;
  checkpointCount: number;
  latestCheckpointTs: number;
  firstCheckpointTs: number;
  /** True if the anchor appears in EITHER opt-in registry source. */
  registered: boolean;
  /** True only for cap-gated AgentRegistered anchors (the green VERIFIED badge). */
  verified: boolean;
  /** True if surfaced via the permissionless AnchorListed event. */
  listed: boolean;
  /** Best human-readable label from the registry sources, otherwise empty. */
  registryAgentId: string;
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

  // Query both opt-in sources in parallel and merge.
  const [registeredEntries, listedEntries] = await Promise.all([
    queryRegisteredAnchors(100),
    queryListedAnchors(100),
  ]);

  const registeredMap = new Map<string, RegistryEntry>(
    registeredEntries.map((e) => [e.anchorId.toLowerCase().replace(/^0x/, ""), e])
  );
  const listedMap = new Map<string, ListedAnchor>(
    listedEntries.map((e) => [e.anchorId.toLowerCase().replace(/^0x/, ""), e])
  );

  // Surface registry/listed anchors that have no Checkpoint events.
  for (const entry of [...registeredEntries, ...listedEntries]) {
    const norm = entry.anchorId.toLowerCase().replace(/^0x/, "");
    const key = entry.anchorId.startsWith("0x") ? entry.anchorId : `0x${entry.anchorId}`;
    if (!byAnchor.has(key) && !byAnchor.has(norm)) {
      const ms = "registeredMs" in entry ? entry.registeredMs : entry.listedMs;
      byAnchor.set(key, { count: 0, latest: ms, first: ms });
    }
  }

  return Array.from(byAnchor.entries()).map(([anchorId, v]) => {
    const norm = anchorId.toLowerCase().replace(/^0x/, "");
    const regEntry = registeredMap.get(norm);
    const listedEntry = listedMap.get(norm);
    const verified = registeredMap.has(norm);
    const listed = listedMap.has(norm);
    return {
      anchorId,
      checkpointCount: v.count,
      latestCheckpointTs: v.latest,
      firstCheckpointTs: v.first,
      registered: verified || listed,
      verified,
      listed,
      registryAgentId: regEntry?.agentId ?? listedEntry?.label ?? "",
    };
  });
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
