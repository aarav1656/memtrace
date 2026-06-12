#!/usr/bin/env node
/**
 * @memtrace/mcp — MCP server exposing MemTrace verifiable agent memory as tools.
 *
 * Transport: stdio (works with Claude Code, Claude Desktop, Cursor, any MCP client).
 *
 * Tools exposed (thin wrappers over @memtrace/core, zero logic duplication):
 *   memtrace_resume   — latest checkpoint state + tail entries (read-only)
 *   memtrace_log      — recent entries, compact list (read-only)
 *   memtrace_show     — full entry at given seq with hash + prev (read-only)
 *   memtrace_verify   — recompute hash chain vs on-chain root, returns ok/badSeq/reason
 *   memtrace_append   — append an entry to the local session trace (write, needs cap)
 *   memtrace_checkpoint — force a checkpoint to Walrus + Sui, returns blobId + digest (write)
 *
 * Config via environment:
 *   MEMTRACE_PACKAGE_ID   — deployed Move package ID (required for all tools)
 *   TRACE_ANCHOR_ID       — TraceAnchor object ID (required for all tools, overridable per-call)
 *   TRACE_CAP_ID          — TraceCap object ID (write tools only)
 *   SUI_NETWORK           — "testnet" | "mainnet" (default: "testnet")
 *   SUI_KEYSTORE_PATH     — path to sui.keystore JSON file (write tools)
 *   SUI_KEY_INDEX         — key index in keystore (default: 1)
 *   WALRUS_PUBLISHER      — Walrus publisher URL (default: testnet)
 *   WALRUS_AGGREGATOR     — Walrus aggregator URL (default: testnet)
 *   WALRUS_EPOCHS         — number of Walrus epochs to store (default: 15)
 *
 * Read-only tools (resume, log, show, verify) work without TRACE_CAP_ID and SUI_KEYSTORE.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import {
  readAnchor,
  resumeTrace,
  verifyChain,
  walrusFetchText,
  walrusPublish,
  submitCheckpoint,
  buildEntry,
  makeSuiClient,
  GENESIS_PREV,
} from "@memtrace/core";
import type { WalrusConfig, TraceEntry, EntryKind } from "@memtrace/core";

// ────────────────────────────────────────────────────────────────────────────
// Config helpers
// ────────────────────────────────────────────────────────────────────────────

/** Load .env from process.cwd() if it exists (non-failing, best-effort). */
function loadEnvFile(): void {
  const envPath = join(process.cwd(), ".env");
  if (!existsSync(envPath)) return;
  try {
    const content = readFileSync(envPath, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();
      if (!(key in process.env)) process.env[key] = value;
    }
  } catch (err) {
    console.error("[mcp] failed to load .env file:", err);
  }
}

function requireEnv(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error(`[mcp] missing required env var: ${key}`);
  return v;
}

function getNetwork(): "testnet" | "mainnet" {
  const n = process.env["SUI_NETWORK"] ?? "testnet";
  if (n !== "testnet" && n !== "mainnet") {
    throw new Error(`[mcp] SUI_NETWORK must be "testnet" or "mainnet", got "${n}"`);
  }
  return n;
}

function getWalrusConfig(): WalrusConfig {
  return {
    publisherUrl:
      process.env["WALRUS_PUBLISHER"] ??
      "https://publisher.walrus-testnet.walrus.space",
    aggregatorUrl:
      process.env["WALRUS_AGGREGATOR"] ??
      "https://aggregator.walrus-testnet.walrus.space",
    epochs: Number(process.env["WALRUS_EPOCHS"] ?? "15"),
  };
}

/**
 * Resolve anchorId: explicit arg wins, then env var TRACE_ANCHOR_ID, then error.
 */
function resolveAnchorId(argAnchorId?: string): string {
  const id = argAnchorId ?? process.env["TRACE_ANCHOR_ID"];
  if (!id) {
    throw new Error(
      "[mcp] anchorId required: pass it as a tool argument or set TRACE_ANCHOR_ID"
    );
  }
  return id;
}

function resolvePackageId(): string {
  return requireEnv("MEMTRACE_PACKAGE_ID");
}

/** Load signer from keystore — required only for write tools. */
function loadSigner(): Ed25519Keypair {
  const keystorePath =
    process.env["SUI_KEYSTORE_PATH"] ??
    join(process.env["HOME"] ?? "/root", ".sui/sui_config/sui.keystore");
  const keyIndex = Number(process.env["SUI_KEY_INDEX"] ?? "1");
  const raw = readFileSync(keystorePath, "utf-8");
  const keys: string[] = JSON.parse(raw);
  if (keys.length === 0) throw new Error("[mcp] keystore is empty");
  const key = keys[keyIndex];
  const keyBytes = Buffer.from(key, "base64");
  const privBytes = keyBytes.slice(1); // skip flag byte
  return Ed25519Keypair.fromSecretKey(privBytes);
}

/** Parse a JSONL string into TraceEntry[]. */
function parseJsonl(text: string): TraceEntry[] {
  return text
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l, idx) => {
      try {
        return JSON.parse(l) as TraceEntry;
      } catch (err) {
        throw new Error(`[mcp] parseJsonl failed at line ${idx}: ${err}`);
      }
    });
}

// ────────────────────────────────────────────────────────────────────────────
// In-memory session buffer for memtrace_append / memtrace_checkpoint
//
// The MCP server process is long-lived (stdio stays open) so we hold a simple
// buffer keyed by anchorId. This is intentionally minimal — agents that need
// multi-process durability should use the full @memtrace/core TraceSession.
// ────────────────────────────────────────────────────────────────────────────

interface SessionBuffer {
  entries: TraceEntry[];
  seq: number;
  lastHash: string;
  session: string;
}

const sessionBuffers = new Map<string, SessionBuffer>();

async function getOrCreateBuffer(anchorId: string): Promise<SessionBuffer> {
  if (sessionBuffers.has(anchorId)) {
    return sessionBuffers.get(anchorId)!;
  }
  // Bootstrap from current anchor state
  const suiClient = makeSuiClient(getNetwork());
  const anchor = await readAnchor(suiClient, anchorId);
  const buf: SessionBuffer = {
    entries: [],
    seq: anchor.entryCount,
    lastHash: anchor.rootHash !== "" ? anchor.rootHash : GENESIS_PREV,
    session: `mcp-${Date.now()}`,
  };
  sessionBuffers.set(anchorId, buf);
  return buf;
}

// ────────────────────────────────────────────────────────────────────────────
// MCP server
// ────────────────────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "memtrace",
  version: "0.1.0",
});

// ── memtrace_resume ──────────────────────────────────────────────────────────

server.registerTool(
  "memtrace_resume",
  {
    description:
      "Fetch the latest checkpoint state and recent entries for a MemTrace anchor. " +
      "Returns anchorId, entryCount, sessionCount, rootHash, blobId, state (last `state` entry body), " +
      "and the tail entries (last N, default 10). Read-only — no cap or signer required.",
    inputSchema: z.object({
      anchorId: z
        .string()
        .optional()
        .describe(
          "TraceAnchor object ID. Falls back to TRACE_ANCHOR_ID env var."
        ),
      tailCount: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Number of tail entries to return (default 10, max 100)."),
    }),
  },
  async ({ anchorId, tailCount = 10 }) => {
    try {
      const id = resolveAnchorId(anchorId);
      const suiClient = makeSuiClient(getNetwork());
      const walrusCfg = getWalrusConfig();
      const result = await resumeTrace(suiClient, walrusCfg, id);
      const tail = result.tail(tailCount);
      const out = {
        anchorId: id,
        entryCount: result.entryCount,
        sessionCount: result.sessionCount,
        rootHash: result.rootHash,
        blobId: result.blobId,
        state: result.state,
        tail,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
      };
    } catch (err) {
      const msg = `[mcp] memtrace_resume failed: ${err}`;
      console.error(msg);
      return {
        content: [{ type: "text" as const, text: msg }],
        isError: true,
      };
    }
  }
);

// ── memtrace_log ─────────────────────────────────────────────────────────────

server.registerTool(
  "memtrace_log",
  {
    description:
      "List recent trace entries in compact form (seq, ts, kind, session, body snippet). " +
      "Read-only — no cap or signer required.",
    inputSchema: z.object({
      anchorId: z
        .string()
        .optional()
        .describe(
          "TraceAnchor object ID. Falls back to TRACE_ANCHOR_ID env var."
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Max entries to return, most recent first (default 20, max 200)."),
    }),
  },
  async ({ anchorId, limit = 20 }) => {
    try {
      const id = resolveAnchorId(anchorId);
      const suiClient = makeSuiClient(getNetwork());
      const walrusCfg = getWalrusConfig();
      const anchor = await readAnchor(suiClient, id);

      if (!anchor.latestBlobId || anchor.latestBlobId === "") {
        const out = { anchorId: id, entries: [], message: "no checkpoints yet" };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
        };
      }

      const jsonlText = await walrusFetchText(walrusCfg, anchor.latestBlobId);
      const all = parseJsonl(jsonlText);
      const entries = all.slice(-limit).map((e) => ({
        seq: e.seq,
        ts: new Date(e.ts).toISOString(),
        kind: e.kind,
        session: e.session,
        body: e.body,
      }));

      const out = {
        anchorId: id,
        agentId: anchor.agentId,
        entryCount: anchor.entryCount,
        blobId: anchor.latestBlobId,
        entries,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
      };
    } catch (err) {
      const msg = `[mcp] memtrace_log failed: ${err}`;
      console.error(msg);
      return {
        content: [{ type: "text" as const, text: msg }],
        isError: true,
      };
    }
  }
);

// ── memtrace_show ─────────────────────────────────────────────────────────────

server.registerTool(
  "memtrace_show",
  {
    description:
      "Show the full details of a single trace entry by seq number: body, hash, prev, ts. " +
      "Read-only — no cap or signer required.",
    inputSchema: z.object({
      seq: z
        .number()
        .int()
        .min(0)
        .describe("Sequence number of the entry to fetch."),
      anchorId: z
        .string()
        .optional()
        .describe(
          "TraceAnchor object ID. Falls back to TRACE_ANCHOR_ID env var."
        ),
    }),
  },
  async ({ seq, anchorId }) => {
    try {
      const id = resolveAnchorId(anchorId);
      const suiClient = makeSuiClient(getNetwork());
      const walrusCfg = getWalrusConfig();
      const anchor = await readAnchor(suiClient, id);

      if (!anchor.latestBlobId || anchor.latestBlobId === "") {
        throw new Error("no checkpoints found for this anchor");
      }

      const jsonlText = await walrusFetchText(walrusCfg, anchor.latestBlobId);
      const entries = parseJsonl(jsonlText);
      const entry = entries.find((e) => e.seq === seq);

      if (!entry) {
        const seqRange =
          entries.length > 0
            ? `${entries[0].seq}..${entries[entries.length - 1].seq}`
            : "none";
        throw new Error(
          `seq ${seq} not found in latest segment (available: ${seqRange})`
        );
      }

      return {
        content: [{ type: "text" as const, text: JSON.stringify(entry, null, 2) }],
      };
    } catch (err) {
      const msg = `[mcp] memtrace_show failed: ${err}`;
      console.error(msg);
      return {
        content: [{ type: "text" as const, text: msg }],
        isError: true,
      };
    }
  }
);

// ── memtrace_verify ──────────────────────────────────────────────────────────

server.registerTool(
  "memtrace_verify",
  {
    description:
      "Verify the hash chain of the latest checkpoint segment against the on-chain root hash. " +
      "Returns { ok, entryCount, rootHash, blobId } on success, or { ok: false, badSeq, reason } on failure. " +
      "Read-only — no cap or signer required.",
    inputSchema: z.object({
      anchorId: z
        .string()
        .optional()
        .describe(
          "TraceAnchor object ID. Falls back to TRACE_ANCHOR_ID env var."
        ),
    }),
  },
  async ({ anchorId }) => {
    try {
      const id = resolveAnchorId(anchorId);
      const suiClient = makeSuiClient(getNetwork());
      const walrusCfg = getWalrusConfig();
      const anchor = await readAnchor(suiClient, id);

      if (!anchor.latestBlobId || anchor.latestBlobId === "") {
        const out = { ok: true, reason: "no checkpoints yet", entryCount: 0, anchorId: id };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
        };
      }

      const jsonlText = await walrusFetchText(walrusCfg, anchor.latestBlobId);
      const entries = parseJsonl(jsonlText);
      const chainResult = verifyChain(entries);

      if (!chainResult.ok) {
        const out = {
          ok: false,
          badSeq: chainResult.badSeq,
          reason: chainResult.reason,
          anchorId: id,
          blobId: anchor.latestBlobId,
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
          isError: true,
        };
      }

      const computedRoot = entries[entries.length - 1].hash;
      const onChainRoot = anchor.rootHash;

      if (computedRoot !== onChainRoot) {
        const out = {
          ok: false,
          reason: `root hash mismatch: on-chain=${onChainRoot} computed=${computedRoot}`,
          badSeq: entries[entries.length - 1].seq,
          anchorId: id,
          blobId: anchor.latestBlobId,
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
          isError: true,
        };
      }

      const out = {
        ok: true,
        entryCount: entries.length,
        anchorEntryCount: anchor.entryCount,
        rootHash: computedRoot,
        blobId: anchor.latestBlobId,
        anchorId: id,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
      };
    } catch (err) {
      const msg = `[mcp] memtrace_verify failed: ${err}`;
      console.error(msg);
      return {
        content: [{ type: "text" as const, text: msg }],
        isError: true,
      };
    }
  }
);

// ── memtrace_append ──────────────────────────────────────────────────────────

server.registerTool(
  "memtrace_append",
  {
    description:
      "Append a new entry to the in-process session trace buffer. " +
      "The entry is hash-chained locally; call memtrace_checkpoint to publish to Walrus + Sui. " +
      "Requires TRACE_ANCHOR_ID (or anchorId arg) to bootstrap seq from the on-chain anchor.",
    inputSchema: z.object({
      kind: z
        .enum(["decision", "observation", "action", "error", "state", "handoff"])
        .describe("Entry kind."),
      body: z
        .record(z.string(), z.unknown())
        .describe("Structured body for the entry (arbitrary JSON object)."),
      anchorId: z
        .string()
        .optional()
        .describe(
          "TraceAnchor object ID. Falls back to TRACE_ANCHOR_ID env var."
        ),
    }),
  },
  async ({ kind, body, anchorId }) => {
    try {
      const id = resolveAnchorId(anchorId);
      const buf = await getOrCreateBuffer(id);

      const entry = buildEntry(
        buf.seq,
        Date.now(),
        buf.session,
        kind as EntryKind,
        body as Record<string, unknown>,
        buf.lastHash
      );

      buf.entries.push(entry);
      buf.seq++;
      buf.lastHash = entry.hash;

      const out = {
        ok: true,
        seq: entry.seq,
        hash: entry.hash,
        kind: entry.kind,
        session: entry.session,
        bufferedCount: buf.entries.length,
        anchorId: id,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
      };
    } catch (err) {
      const msg = `[mcp] memtrace_append failed: ${err}`;
      console.error(msg);
      return {
        content: [{ type: "text" as const, text: msg }],
        isError: true,
      };
    }
  }
);

// ── memtrace_checkpoint ──────────────────────────────────────────────────────

server.registerTool(
  "memtrace_checkpoint",
  {
    description:
      "Publish all buffered entries to Walrus and anchor the root hash on Sui. " +
      "Returns { blobId, digest, fromSeq, toSeq, rootHash }. " +
      "Requires TRACE_CAP_ID env var and a valid SUI_KEYSTORE_PATH with a funded key.",
    inputSchema: z.object({
      anchorId: z
        .string()
        .optional()
        .describe(
          "TraceAnchor object ID. Falls back to TRACE_ANCHOR_ID env var."
        ),
    }),
  },
  async ({ anchorId }) => {
    try {
      const id = resolveAnchorId(anchorId);
      const capId = requireEnv("TRACE_CAP_ID");
      const packageId = resolvePackageId();
      const network = getNetwork();
      const walrusCfg = getWalrusConfig();

      const buf = sessionBuffers.get(id);
      if (!buf || buf.entries.length === 0) {
        const out = { ok: true, message: "buffer is empty, nothing to checkpoint", anchorId: id };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
        };
      }

      const signer = loadSigner();
      const suiClient = makeSuiClient(network);

      const segment = [...buf.entries];
      const fromSeq = segment[0].seq;
      const toSeq = segment[segment.length - 1].seq + 1;
      const rootHash = segment[segment.length - 1].hash;

      // Publish to Walrus
      const jsonl = segment.map((e) => JSON.stringify(e)).join("\n") + "\n";
      console.error(
        `[mcp] WALRUS_PUT_STARTED seqs=${fromSeq}..${segment[segment.length - 1].seq} bytes=${jsonl.length}`
      );
      const blobId = await walrusPublish(walrusCfg, jsonl);
      console.error(`[mcp] walrus blob published: ${blobId}`);

      // Anchor on Sui
      const digest = await submitCheckpoint(
        { network, packageId, anchorId: id, capId, signer },
        suiClient,
        blobId,
        fromSeq,
        toSeq,
        rootHash
      );
      console.error(`[mcp] checkpoint anchored: digest=${digest}`);

      // Clear buffer on success
      buf.entries = [];

      const out = {
        ok: true,
        blobId,
        digest,
        fromSeq,
        toSeq: toSeq - 1,
        rootHash,
        anchorId: id,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
      };
    } catch (err) {
      const msg = `[mcp] memtrace_checkpoint failed: ${err}`;
      console.error(msg);
      return {
        content: [{ type: "text" as const, text: msg }],
        isError: true,
      };
    }
  }
);

// ────────────────────────────────────────────────────────────────────────────
// Start
// ────────────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  loadEnvFile();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[mcp] MemTrace MCP server started (stdio transport)");
}

main().catch((err) => {
  console.error("[mcp] fatal startup error:", err);
  process.exit(1);
});
