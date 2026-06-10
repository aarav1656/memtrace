/**
 * resume.ts: Resume a MemTrace trace from an on-chain anchor.
 *
 * Reads the anchor state from Sui, fetches the latest segment from Walrus,
 * verifies the hash chain, extracts state, and provides tail(n).
 *
 * resume() requires only public data: anchor object read + aggregator fetch.
 * No signing keys needed for reading plaintext traces.
 */

import type { SuiClient } from "@mysten/sui/client";
import { readAnchor } from "./anchor.js";
import { walrusFetchText } from "./walrus.js";
import { verifyChain, verifyChainWithRoot, type TraceEntry } from "./chain.js";
import type { WalrusConfig } from "./walrus.js";

export interface ResumeResult {
  /** The latest state entry body (last entry with kind="state"), or null if none. */
  state: Record<string, unknown> | null;
  /** All entries in the latest segment. */
  entries: TraceEntry[];
  /** The on-chain entry count (toSeq from last checkpoint). */
  entryCount: number;
  /** The on-chain root hash. */
  rootHash: string;
  /** The Walrus blob ID of the latest segment. */
  blobId: string;
  /** The session count from the anchor. */
  sessionCount: number;
  /** Last n entries. */
  tail(n: number): TraceEntry[];
  /** Verify the chain against the on-chain root hash. Throws on mismatch. */
  verify(): void;
}

/**
 * Resume a trace from an on-chain anchor.
 * Fetches the latest checkpoint segment and verifies the chain.
 */
export async function resumeTrace(
  client: SuiClient,
  walrusCfg: WalrusConfig,
  anchorId: string
): Promise<ResumeResult> {
  // Read the anchor state from Sui
  const anchor = await readAnchor(client, anchorId);

  if (!anchor.latestBlobId || anchor.latestBlobId === "") {
    // No checkpoints yet
    return {
      state: null,
      entries: [],
      entryCount: 0,
      rootHash: anchor.rootHash,
      blobId: "",
      sessionCount: anchor.sessionCount,
      tail: () => [],
      verify: () => {},
    };
  }

  // Fetch the latest segment from Walrus
  const jsonlText = await walrusFetchText(walrusCfg, anchor.latestBlobId);
  const entries = parseJsonl(jsonlText);

  // Verify the chain integrity
  const chainResult = verifyChain(entries);
  if (!chainResult.ok) {
    throw new Error(
      `[resume] chain verification failed: ${chainResult.reason} (seq ${chainResult.badSeq})`
    );
  }

  // Extract the last state entry
  const stateEntries = entries.filter((e) => e.kind === "state");
  const state =
    stateEntries.length > 0
      ? stateEntries[stateEntries.length - 1].body
      : null;

  const rootHash = anchor.rootHash;

  return {
    state,
    entries,
    entryCount: anchor.entryCount,
    rootHash,
    blobId: anchor.latestBlobId,
    sessionCount: anchor.sessionCount,
    tail(n: number): TraceEntry[] {
      return entries.slice(-n);
    },
    verify(): void {
      if (rootHash === "") return; // no checkpoints yet
      const result = verifyChainWithRoot(entries, rootHash);
      if (!result.ok) {
        throw new Error(
          `[resume] verify failed: ${result.reason} (seq ${result.badSeq})`
        );
      }
    },
  };
}

/**
 * Parse a JSONL string into an array of TraceEntry objects.
 * Skips blank lines and logs parse errors.
 */
function parseJsonl(text: string): TraceEntry[] {
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line, idx) => {
      try {
        return JSON.parse(line) as TraceEntry;
      } catch (err) {
        console.error(`[resume] parseJsonl: failed to parse line ${idx}:`, err);
        throw err;
      }
    });
}

export { parseJsonl };
