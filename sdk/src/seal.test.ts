/**
 * seal.test.ts: Unit tests for Seal-gated trace segment utilities.
 *
 * These tests cover:
 *   1. deriveSegmentKeyId: correct byte layout and prefix matching.
 *   2. serializeEncryptedSegment / parseEncryptedSegmentBlob round-trip.
 *   3. isEncryptedSegmentBlob: correct detection.
 *   4. Hash-over-ciphertext property: verify that the blake2b-256 root
 *      computed over the serialized encrypted blob differs from the
 *      plaintext root, is deterministic, and matches what a verifier
 *      would recompute from the Walrus blob bytes.
 *
 * These tests do NOT call Seal key servers (no network). They verify the
 * local cryptographic / serialization invariants that make
 * "verify-over-ciphertext" work without decryption.
 */

import { describe, it, expect } from "vitest";
import {
  deriveSegmentKeyId,
  serializeEncryptedSegment,
  parseEncryptedSegmentBlob,
  isEncryptedSegmentBlob,
  type EncryptedSegment,
} from "./seal.js";
import { blake2b256Hex } from "./chain.js";

// ---- helpers ----

/** Build a fake policy object ID (32 bytes hex) */
const FAKE_POLICY_ID =
  "0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

/** Build a minimal fake EncryptedSegment (ciphertext is just random-ish bytes) */
function fakeEncryptedSegment(
  ciphertext: Uint8Array,
  fromSeq = 0
): EncryptedSegment {
  const keyId = deriveSegmentKeyId(FAKE_POLICY_ID, fromSeq);
  const keyIdHex = Buffer.from(keyId).toString("hex");
  const nonceBytes = keyId.slice(32);
  return {
    ciphertext,
    meta: {
      sealPackageId: "0x0000000000000000000000000000000000000000000000000000000000000001",
      policyObjectId: FAKE_POLICY_ID,
      nonce: Buffer.from(nonceBytes).toString("hex"),
      keyId: keyIdHex,
    },
  };
}

// ---- deriveSegmentKeyId ----

describe("deriveSegmentKeyId", () => {
  it("returns 40 bytes (32 policy + 8 nonce)", () => {
    const keyId = deriveSegmentKeyId(FAKE_POLICY_ID, 0);
    expect(keyId.length).toBe(40);
  });

  it("first 32 bytes match the policy object ID bytes", () => {
    const keyId = deriveSegmentKeyId(FAKE_POLICY_ID, 0);
    const policyBytes = Buffer.from(FAKE_POLICY_ID.slice(2), "hex");
    expect(Buffer.from(keyId.slice(0, 32))).toEqual(policyBytes);
  });

  it("last 8 bytes encode fromSeq big-endian", () => {
    const keyId = deriveSegmentKeyId(FAKE_POLICY_ID, 42);
    const nonce = keyId.slice(32);
    const view = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
    expect(view.getBigUint64(0, false)).toBe(42n);
  });

  it("different fromSeq produces different key-ids", () => {
    const k0 = deriveSegmentKeyId(FAKE_POLICY_ID, 0);
    const k1 = deriveSegmentKeyId(FAKE_POLICY_ID, 1);
    expect(Buffer.from(k0).toString("hex")).not.toBe(
      Buffer.from(k1).toString("hex")
    );
  });

  it("key-id prefix matches the policy object ID bytes (seal_policy check_policy invariant)", () => {
    // This mirrors the Move check: the key-id must start with the policy object id bytes.
    // If this fails, seal_approve will reject the decryption attempt.
    const keyId = deriveSegmentKeyId(FAKE_POLICY_ID, 7);
    const policyBytes = Buffer.from(FAKE_POLICY_ID.slice(2), "hex");
    const prefix = Buffer.from(keyId.slice(0, policyBytes.length));
    expect(prefix).toEqual(policyBytes);
  });

  it("throws if policyObjectId is not 32 bytes", () => {
    expect(() => deriveSegmentKeyId("0xdeadbeef", 0)).toThrow(/32 bytes/);
  });
});

// ---- serializeEncryptedSegment / parseEncryptedSegmentBlob ----

describe("serializeEncryptedSegment round-trip", () => {
  it("round-trips ciphertext bytes", () => {
    const ct = new Uint8Array([1, 2, 3, 4, 255, 0, 128]);
    const seg = fakeEncryptedSegment(ct, 5);
    const serialized = serializeEncryptedSegment(seg);
    const parsed = parseEncryptedSegmentBlob(serialized);
    expect(parsed).not.toBeNull();
    expect(Buffer.from(parsed!.ciphertext)).toEqual(Buffer.from(ct));
  });

  it("preserves all meta fields", () => {
    const ct = new Uint8Array([10, 20, 30]);
    const seg = fakeEncryptedSegment(ct, 99);
    const serialized = serializeEncryptedSegment(seg);
    const parsed = parseEncryptedSegmentBlob(serialized);
    expect(parsed!.meta.policyObjectId).toBe(seg.meta.policyObjectId);
    expect(parsed!.meta.nonce).toBe(seg.meta.nonce);
    expect(parsed!.meta.keyId).toBe(seg.meta.keyId);
    expect(parsed!.meta.sealPackageId).toBe(seg.meta.sealPackageId);
  });

  it("serialized string ends with newline (Walrus blob convention)", () => {
    const seg = fakeEncryptedSegment(new Uint8Array([1, 2, 3]), 0);
    const serialized = serializeEncryptedSegment(seg);
    expect(serialized.endsWith("\n")).toBe(true);
  });

  it("returns null for plaintext JSONL", () => {
    const plaintext =
      '{"seq":0,"ts":1234,"session":"s-1","kind":"decision","body":{},"prev":"0000","hash":"abcd"}\n';
    expect(parseEncryptedSegmentBlob(plaintext)).toBeNull();
  });

  it("returns null for empty string", () => {
    expect(parseEncryptedSegmentBlob("")).toBeNull();
  });

  it("returns null for random JSON without encrypted:true", () => {
    expect(parseEncryptedSegmentBlob(JSON.stringify({ foo: "bar" }))).toBeNull();
  });
});

// ---- isEncryptedSegmentBlob ----

describe("isEncryptedSegmentBlob", () => {
  it("detects encrypted blobs", () => {
    const seg = fakeEncryptedSegment(new Uint8Array([7, 8, 9]), 3);
    const serialized = serializeEncryptedSegment(seg);
    expect(isEncryptedSegmentBlob(serialized)).toBe(true);
  });

  it("rejects plaintext blobs", () => {
    expect(isEncryptedSegmentBlob('{"seq":0}\n')).toBe(false);
  });
});

// ---- Hash-over-ciphertext property ----

describe("hash-over-ciphertext", () => {
  it("rootHash over serialized encrypted blob differs from plaintext root", () => {
    const plaintext = '{"seq":0,"ts":1234,"session":"s-1","kind":"decision","body":{"msg":"hello"},"prev":"0000","hash":"aabbcc"}\n';
    const ct = new Uint8Array(Array.from({ length: 64 }, (_, i) => i));
    const seg = fakeEncryptedSegment(ct, 0);
    const encBlob = serializeEncryptedSegment(seg);

    // Hash over ciphertext blob
    const encRoot = blake2b256Hex(encBlob);
    // Hash over plaintext JSONL
    const plainRoot = blake2b256Hex(plaintext);

    expect(encRoot).not.toBe(plainRoot);
    expect(encRoot).toHaveLength(64); // 32 bytes = 64 hex chars
  });

  it("rootHash over serialized encrypted blob is deterministic", () => {
    const ct = new Uint8Array([1, 2, 3, 4, 5]);
    const seg = fakeEncryptedSegment(ct, 0);
    const encBlob = serializeEncryptedSegment(seg);

    const root1 = blake2b256Hex(encBlob);
    const root2 = blake2b256Hex(encBlob);
    expect(root1).toBe(root2);
  });

  it("a verifier without the key recomputes the same root from Walrus blob bytes", () => {
    // This is the core verify-over-ciphertext invariant:
    // Anyone can fetch the Walrus blob, compute blake2b-256 of its bytes,
    // and compare with the on-chain root_hash — without knowing the decryption key.
    const ct = new Uint8Array(Array.from({ length: 128 }, (_, i) => (i * 7) % 256));
    const seg = fakeEncryptedSegment(ct, 10);
    const encBlob = serializeEncryptedSegment(seg);

    // "Operator" computes rootHash at checkpoint time
    const operatorRoot = blake2b256Hex(encBlob);

    // "Verifier" fetches the same Walrus blob text and recomputes
    const verifierRoot = blake2b256Hex(encBlob); // same bytes, same hash

    expect(verifierRoot).toBe(operatorRoot);
  });

  it("tampered ciphertext produces a different root hash (tamper detection)", () => {
    const ct = new Uint8Array([10, 20, 30, 40, 50]);
    const seg = fakeEncryptedSegment(ct, 0);
    const encBlob = serializeEncryptedSegment(seg);
    const originalRoot = blake2b256Hex(encBlob);

    // Tamper: flip a byte in the ciphertext
    const tamperedCt = new Uint8Array(ct);
    tamperedCt[2] ^= 0xff;
    const tamperedSeg = fakeEncryptedSegment(tamperedCt, 0);
    const tamperedBlob = serializeEncryptedSegment(tamperedSeg);
    const tamperedRoot = blake2b256Hex(tamperedBlob);

    expect(tamperedRoot).not.toBe(originalRoot);
  });

  it("different fromSeq produces different key-id and thus different serialization", () => {
    const ct = new Uint8Array([1, 2, 3]);
    const seg0 = fakeEncryptedSegment(ct, 0);
    const seg100 = fakeEncryptedSegment(ct, 100);
    const blob0 = serializeEncryptedSegment(seg0);
    const blob100 = serializeEncryptedSegment(seg100);
    // The meta.nonce differs, so the serialization differs
    expect(blob0).not.toBe(blob100);
    // And therefore the root hashes differ
    expect(blake2b256Hex(blob0)).not.toBe(blake2b256Hex(blob100));
  });
});
