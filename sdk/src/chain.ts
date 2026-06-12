/**
 * chain.ts: canonical hash-chain for MemTrace entries.
 *
 * Spec (PRD 4.1, frozen):
 *   - Canonical JSON: sorted keys, no whitespace, UTF-8
 *   - Hash algorithm: blake2b-256 via @noble/hashes
 *   - Genesis prev: 32 zero bytes as hex string ("0000...0000", 64 chars)
 *   - Entry hash: blake2b-256 over canonical-JSON of the entry WITHOUT the `hash` field
 *   - prev field: hex encoding of previous entry's hash bytes
 *
 * DO NOT change any of these constants without regenerating fixtures/chain-golden.jsonl
 * and editing PRD.md section 4.1 in the same commit.
 */

import { blake2b } from "@noble/hashes/blake2b";

export type EntryKind =
  | "decision"
  | "observation"
  | "action"
  | "error"
  | "state"
  | "handoff"
  | "artifact";

export interface TraceEntry {
  seq: number;
  ts: number;
  session: string;
  kind: EntryKind;
  body: Record<string, unknown>;
  prev: string; // hex blake2b-256 of previous entry (64 hex chars), or genesis zeros
  hash: string; // hex blake2b-256 of canonical-JSON of this entry without `hash`
}

/** 32 zero bytes as a 64-char hex string. Used as `prev` for the genesis entry (seq=0). */
export const GENESIS_PREV =
  "0000000000000000000000000000000000000000000000000000000000000000";

/**
 * Produce the canonical JSON representation of a value:
 * sorted keys, no whitespace, UTF-8. Spec-frozen.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return JSON.stringify(value);
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${pairs.join(",")}}`;
}

/** Compute blake2b-256 over a UTF-8 string, return lowercase hex. */
export function blake2b256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const hash = blake2b(bytes, { dkLen: 32 });
  return Buffer.from(hash).toString("hex");
}

/** Compute blake2b-256 over raw bytes, return lowercase hex. */
export function blake2b256HexFromBytes(bytes: Uint8Array): string {
  const hash = blake2b(bytes, { dkLen: 32 });
  return Buffer.from(hash).toString("hex");
}

/**
 * Compute the hash for a TraceEntry (excluding the `hash` field itself).
 * Input: canonical JSON of {seq, ts, session, kind, body, prev}.
 */
export function computeEntryHash(entry: Omit<TraceEntry, "hash">): string {
  const forHash: Record<string, unknown> = {
    seq: entry.seq,
    ts: entry.ts,
    session: entry.session,
    kind: entry.kind,
    body: entry.body,
    prev: entry.prev,
  };
  return blake2b256Hex(canonicalJson(forHash));
}

/**
 * Build a complete TraceEntry, computing `prev` from the previous entry's hash
 * and computing `hash` over the canonical representation.
 */
export function buildEntry(
  seq: number,
  ts: number,
  session: string,
  kind: EntryKind,
  body: Record<string, unknown>,
  previousHash: string
): TraceEntry {
  const prev = seq === 0 ? GENESIS_PREV : previousHash;
  const withoutHash: Omit<TraceEntry, "hash"> = {
    seq,
    ts,
    session,
    kind,
    body,
    prev,
  };
  const hash = computeEntryHash(withoutHash);
  return { ...withoutHash, hash };
}

/**
 * Verify the integrity of a sequence of entries.
 * Returns { ok: true } or { ok: false, badSeq: number, reason: string }.
 */
export interface VerifyResult {
  ok: boolean;
  badSeq?: number;
  reason?: string;
}

export function verifyChain(entries: TraceEntry[]): VerifyResult {
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];

    // Verify seq is monotonic and gapless starting from the first entry's seq
    if (i > 0) {
      const prev = entries[i - 1];
      if (e.seq !== prev.seq + 1) {
        return {
          ok: false,
          badSeq: e.seq,
          reason: `seq gap: expected ${prev.seq + 1}, got ${e.seq}`,
        };
      }
      // Verify prev field matches previous entry's hash
      if (e.prev !== prev.hash) {
        return {
          ok: false,
          badSeq: e.seq,
          reason: `prev mismatch at seq ${e.seq}: expected ${prev.hash}, got ${e.prev}`,
        };
      }
    } else {
      // First entry: prev must be genesis zeros if seq=0, or any valid hex if resuming mid-chain
      if (e.seq === 0 && e.prev !== GENESIS_PREV) {
        return {
          ok: false,
          badSeq: e.seq,
          reason: `genesis entry (seq=0) must have prev=${GENESIS_PREV}, got ${e.prev}`,
        };
      }
    }

    // Recompute hash and verify
    const expected = computeEntryHash({
      seq: e.seq,
      ts: e.ts,
      session: e.session,
      kind: e.kind,
      body: e.body,
      prev: e.prev,
    });
    if (e.hash !== expected) {
      return {
        ok: false,
        badSeq: e.seq,
        reason: `hash mismatch at seq ${e.seq}: expected ${expected}, got ${e.hash}`,
      };
    }
  }
  return { ok: true };
}

/**
 * Verify a chain segment against an expected root hash (the last entry's hash).
 * Used by resume.ts to confirm an anchored blob matches the on-chain commitment.
 */
export function verifyChainWithRoot(
  entries: TraceEntry[],
  expectedRootHash: string
): VerifyResult {
  const chainResult = verifyChain(entries);
  if (!chainResult.ok) return chainResult;
  if (entries.length === 0) {
    return { ok: false, reason: "empty entry list" };
  }
  const actualRoot = entries[entries.length - 1].hash;
  if (actualRoot !== expectedRootHash) {
    return {
      ok: false,
      badSeq: entries[entries.length - 1].seq,
      reason: `root hash mismatch: on-chain=${expectedRootHash}, computed=${actualRoot}`,
    };
  }
  return { ok: true };
}
