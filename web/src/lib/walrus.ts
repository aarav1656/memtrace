/**
 * walrus.ts: Walrus aggregator fetch for the web replay page.
 * Read-only: fetches blob content by blobId. No publishing.
 * Retries with backoff per KNOWN-RPC-ISSUES.md patterns.
 */

import { WALRUS_AGGREGATOR } from "./constants";
import type { TraceEntry } from "@memtrace/core";

const RETRY_ATTEMPTS = 3;
const RETRY_BASE_MS = 500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetch a blob from the Walrus aggregator and parse as JSONL trace entries.
 * Returns an empty array if blobId is empty.
 */
export async function fetchSegment(blobId: string): Promise<TraceEntry[]> {
  if (!blobId) return [];

  const url = `${WALRUS_AGGREGATOR}/v1/blobs/${blobId}`;

  for (let attempt = 0; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`[walrus] aggregator HTTP ${res.status}: ${text}`);
      }

      const text = await res.text();
      return parseJsonl(text);
    } catch (err) {
      if (attempt === RETRY_ATTEMPTS) {
        console.error(`[walrus] fetchSegment failed after retries for blob ${blobId}:`, err);
        throw err;
      }
      const backoff = RETRY_BASE_MS * Math.pow(2, attempt);
      console.error(`[walrus] fetchSegment attempt ${attempt + 1} failed, retrying in ${backoff}ms:`, err);
      await sleep(backoff);
    }
  }
  throw new Error("[walrus] fetchSegment: exhausted retries");
}

function parseJsonl(text: string): TraceEntry[] {
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line, idx) => {
      try {
        return JSON.parse(line) as TraceEntry;
      } catch (err) {
        console.error(`[walrus] parseJsonl: failed to parse line ${idx}:`, err);
        throw err;
      }
    });
}
