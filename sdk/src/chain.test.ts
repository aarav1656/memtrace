/**
 * chain.test.ts: Unit tests for the hash-chain spec (PRD 4.1).
 *
 * The golden fixture test is the contract: any change to hashing, canonicalization,
 * or the entry schema that causes these hashes to differ means the spec has changed,
 * which requires regenerating fixtures/chain-golden.jsonl AND editing PRD.md 4.1.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import {
  canonicalJson,
  blake2b256Hex,
  computeEntryHash,
  buildEntry,
  verifyChain,
  verifyChainWithRoot,
  GENESIS_PREV,
  type TraceEntry,
} from "./chain.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = join(__dirname, "../fixtures/chain-golden.jsonl");

// Load golden fixture
const goldenEntries: TraceEntry[] = readFileSync(GOLDEN_PATH, "utf-8")
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l) as TraceEntry);

describe("canonicalJson", () => {
  it("sorts keys", () => {
    expect(canonicalJson({ z: 1, a: 2, m: 3 })).toBe('{"a":2,"m":3,"z":1}');
  });

  it("no whitespace", () => {
    const result = canonicalJson({ key: "value", num: 42 });
    expect(result).not.toContain(" ");
  });

  it("nested objects are sorted recursively", () => {
    const result = canonicalJson({ b: { y: 1, x: 2 }, a: { d: 3, c: 4 } });
    expect(result).toBe('{"a":{"c":4,"d":3},"b":{"x":2,"y":1}}');
  });

  it("handles arrays without sorting elements", () => {
    expect(canonicalJson({ arr: [3, 1, 2] })).toBe('{"arr":[3,1,2]}');
  });

  it("handles null", () => {
    expect(canonicalJson(null)).toBe("null");
  });

  it("handles primitive values", () => {
    expect(canonicalJson(42)).toBe("42");
    expect(canonicalJson("hello")).toBe('"hello"');
    expect(canonicalJson(true)).toBe("true");
  });
});

describe("blake2b256Hex", () => {
  it("produces 64 hex chars (32 bytes)", () => {
    const hash = blake2b256Hex("test");
    expect(hash).toHaveLength(64);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is deterministic", () => {
    expect(blake2b256Hex("hello")).toBe(blake2b256Hex("hello"));
  });

  it("differs for different inputs", () => {
    expect(blake2b256Hex("a")).not.toBe(blake2b256Hex("b"));
  });
});

describe("GENESIS_PREV", () => {
  it("is 64 zero chars (32 zero bytes)", () => {
    expect(GENESIS_PREV).toHaveLength(64);
    expect(GENESIS_PREV).toMatch(/^0{64}$/);
  });
});

describe("buildEntry", () => {
  it("genesis entry has GENESIS_PREV as prev", () => {
    const entry = buildEntry(0, 1718064000000, "s-1", "decision", { x: 1 }, GENESIS_PREV);
    expect(entry.prev).toBe(GENESIS_PREV);
    expect(entry.seq).toBe(0);
  });

  it("subsequent entry links to previous hash", () => {
    const first = buildEntry(0, 1000, "s-1", "decision", {}, GENESIS_PREV);
    const second = buildEntry(1, 2000, "s-1", "observation", {}, first.hash);
    expect(second.prev).toBe(first.hash);
  });

  it("hash field is 64 hex chars", () => {
    const entry = buildEntry(0, 1000, "s-1", "decision", {}, GENESIS_PREV);
    expect(entry.hash).toHaveLength(64);
    expect(entry.hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("verifyChain", () => {
  it("accepts a valid chain", () => {
    const entries: TraceEntry[] = [];
    let lastHash = GENESIS_PREV;
    for (let i = 0; i < 5; i++) {
      const e = buildEntry(i, 1000 + i, "s-1", "decision", { i }, lastHash);
      entries.push(e);
      lastHash = e.hash;
    }
    expect(verifyChain(entries).ok).toBe(true);
  });

  it("detects a tampered hash", () => {
    const entries: TraceEntry[] = [];
    let lastHash = GENESIS_PREV;
    for (let i = 0; i < 5; i++) {
      const e = buildEntry(i, 1000 + i, "s-1", "decision", { i }, lastHash);
      entries.push(e);
      lastHash = e.hash;
    }
    // Mutate entry 2's body (but leave hash unchanged)
    entries[2] = { ...entries[2], body: { tampered: true } };
    const result = verifyChain(entries);
    expect(result.ok).toBe(false);
    expect(result.badSeq).toBe(2);
  });

  it("detects a seq gap", () => {
    const e0 = buildEntry(0, 1000, "s-1", "decision", {}, GENESIS_PREV);
    const e2 = buildEntry(2, 1001, "s-1", "decision", {}, e0.hash);
    const result = verifyChain([e0, e2]);
    expect(result.ok).toBe(false);
    expect(result.badSeq).toBe(2);
  });

  it("detects wrong prev", () => {
    const e0 = buildEntry(0, 1000, "s-1", "decision", {}, GENESIS_PREV);
    const badPrev = "a".repeat(64);
    const e1: TraceEntry = { seq: 1, ts: 1001, session: "s-1", kind: "decision", body: {}, prev: badPrev, hash: "" };
    e1.hash = computeEntryHash(e1);
    const result = verifyChain([e0, e1]);
    expect(result.ok).toBe(false);
    expect(result.badSeq).toBe(1);
  });

  it("returns ok for empty chain", () => {
    expect(verifyChain([]).ok).toBe(true);
  });
});

describe("verifyChainWithRoot", () => {
  it("passes when root matches", () => {
    const entries: TraceEntry[] = [];
    let lastHash = GENESIS_PREV;
    for (let i = 0; i < 3; i++) {
      const e = buildEntry(i, 1000 + i, "s-1", "decision", { i }, lastHash);
      entries.push(e);
      lastHash = e.hash;
    }
    const result = verifyChainWithRoot(entries, entries[2].hash);
    expect(result.ok).toBe(true);
  });

  it("fails when root mismatches", () => {
    const entries: TraceEntry[] = [];
    let lastHash = GENESIS_PREV;
    for (let i = 0; i < 3; i++) {
      const e = buildEntry(i, 1000 + i, "s-1", "decision", { i }, lastHash);
      entries.push(e);
      lastHash = e.hash;
    }
    const result = verifyChainWithRoot(entries, "b".repeat(64));
    expect(result.ok).toBe(false);
  });
});

describe("artifact kind in EntryKind union", () => {
  it("buildEntry accepts 'artifact' as kind", () => {
    const entry = buildEntry(
      0,
      1718064000000,
      "s-1",
      "artifact",
      {
        role: "output",
        blobId: "tZXVxMmz7HxVO0eY43sJ-YI8CW3IZZkFcpNKHOGHk8Q",
        contentHash: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
        label: "dataset",
      },
      GENESIS_PREV
    );
    expect(entry.kind).toBe("artifact");
    expect(entry.hash).toHaveLength(64);
    expect(entry.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("artifact entries pass verifyChain", () => {
    const entries: TraceEntry[] = [];
    let lastHash = GENESIS_PREV;
    const kinds = ["decision", "artifact", "artifact", "observation"] as const;
    for (let i = 0; i < kinds.length; i++) {
      const body =
        kinds[i] === "artifact"
          ? {
              role: i === 1 ? "output" : "input",
              blobId: `blob-${i}`,
              contentHash: "a".repeat(64),
              label: `step-${i}`,
            }
          : { x: i };
      const e = buildEntry(i, 1000 + i, "s-1", kinds[i], body, lastHash);
      entries.push(e);
      lastHash = e.hash;
    }
    expect(verifyChain(entries).ok).toBe(true);
  });

  it("artifact kind does NOT change golden entry hashes (hashing is untouched)", () => {
    // Adding 'artifact' to the union is a TypeScript type change only.
    // The hash function does not change. Golden fixture must still pass.
    const e = buildEntry(0, 1718064000000, "s-1", "decision", { signal: "buy", confidence: 0.85, asset: "BTC" }, GENESIS_PREV);
    expect(e.hash).toBe("c371b9122e5272cc70025c282460791c015da9d8073ef1e7d8ccd4e5dc40677b");
  });
});

describe("chain-golden.jsonl fixture", () => {
  it("fixture has exactly 20 entries", () => {
    expect(goldenEntries).toHaveLength(20);
  });

  it("all entries pass chain verification", () => {
    const result = verifyChain(goldenEntries);
    if (!result.ok) {
      throw new Error(`Golden fixture failed at seq ${result.badSeq}: ${result.reason}`);
    }
    expect(result.ok).toBe(true);
  });

  it("entry 0 has genesis prev", () => {
    expect(goldenEntries[0].prev).toBe(GENESIS_PREV);
  });

  it("each entry's hash matches recomputed hash", () => {
    for (const entry of goldenEntries) {
      const expected = computeEntryHash({
        seq: entry.seq,
        ts: entry.ts,
        session: entry.session,
        kind: entry.kind,
        body: entry.body,
        prev: entry.prev,
      });
      expect(entry.hash).toBe(expected);
    }
  });

  it("locked: entry 0 hash matches golden", () => {
    // This is the LOCKED hash. If this fails, the spec changed.
    expect(goldenEntries[0].hash).toBe(
      "c371b9122e5272cc70025c282460791c015da9d8073ef1e7d8ccd4e5dc40677b"
    );
  });

  it("locked: entry 19 hash matches golden", () => {
    // This is the LOCKED hash for the final entry. If this fails, the spec changed.
    expect(goldenEntries[19].hash).toBe(
      "e4b740f654cc0748c4df448bb714a3cee20e669a6361663ae03c77fb90091015"
    );
  });

  it("locked: all 20 exact hashes match", () => {
    const expectedHashes = goldenEntries.map((e) => e.hash);
    for (let i = 0; i < goldenEntries.length; i++) {
      const recomputed = computeEntryHash({
        seq: goldenEntries[i].seq,
        ts: goldenEntries[i].ts,
        session: goldenEntries[i].session,
        kind: goldenEntries[i].kind,
        body: goldenEntries[i].body,
        prev: goldenEntries[i].prev,
      });
      expect(recomputed).toBe(expectedHashes[i]);
    }
  });
});
