/**
 * seal.ts: Seal threshold-encryption for MemTrace trace segments.
 *
 * Design (PRD-RESEARCH-V2 Feature 1):
 *   - Each segment's BODY bytes are encrypted with Seal under an allowlist policy
 *     keyed to the trace owner (and optional auditors).
 *   - The entry hash is computed over the CIPHERTEXT bytes, so the hash chain
 *     and on-chain root still verify WITHOUT decryption.
 *   - seq / ts / kind / prev fields stay public in every entry.
 *   - `verify` works unchanged on encrypted traces (hashes are over ciphertext).
 *   - Only the policy allowlist (owner + auditors) can decrypt segment bodies.
 *
 * Key-id format per seal_policy.move:
 *   id = policyObjectId_bytes (32 bytes) ++ segmentNonce_bytes (8 bytes)
 *   The segmentNonce is derived from fromSeq to make each segment's key unique.
 *
 * Seal SDK used: @mysten/seal@1.2.0
 * Key servers (testnet):
 *   - mysten-testnet-1: 0x73d05d62c18d9374e3ea529e8e0ed6161da1a141a94d3f76ae3fe4e99356db75
 *   - mysten-testnet-2: 0xf5d14a81a982144ae441cd7d64b09027f116a468bd36e7eca494f750591623c8
 *   Decentralized (3-of-5 committee):
 *     objectId: 0xb012378c9f3799fb5b1a7083da74a4069e3c3f1c93de0b27212a5799ce1e1e98
 *     aggregatorUrl: https://seal-aggregator-testnet.mystenlabs.com
 *
 * KNOWN-RPC-ISSUES.md #6: SEAL_SERVER_CONFIGS (not SEAL_KEY_SERVERS).
 */

import { SealClient, SessionKey } from "@mysten/seal";
import { SuiClient, getFullnodeUrl } from "@mysten/sui/client";
import { Transaction } from "@mysten/sui/transactions";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";

/** Decode a 0x-prefixed hex string to Uint8Array. */
function fromHEX(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

// ---- Testnet key server configs (Open mode, no API key required) ----

/** Mysten Labs independent testnet key servers (Open mode). Use 2-of-2 threshold. */
export const SEAL_KEY_SERVERS_TESTNET = [
  {
    objectId:
      "0x73d05d62c18d9374e3ea529e8e0ed6161da1a141a94d3f76ae3fe4e99356db75",
    weight: 1,
  },
  {
    objectId:
      "0xf5d14a81a982144ae441cd7d64b09027f116a468bd36e7eca494f750591623c8",
    weight: 1,
  },
];

/** Mysten Labs decentralized committee (3-of-5, testnet). Single server config entry. */
export const SEAL_COMMITTEE_TESTNET = [
  {
    objectId:
      "0xb012378c9f3799fb5b1a7083da74a4069e3c3f1c93de0b27212a5799ce1e1e98",
    aggregatorUrl: "https://seal-aggregator-testnet.mystenlabs.com",
    weight: 1,
  },
];

// ---- Types ----

export interface SealConfig {
  /**
   * The deployed seal_policy package ID (memtrace package after redeploy with seal_policy).
   * Example: "0x8299d1d2860de44e3cf94397da2972ad511a9018e1a1efdcee5dc41e4e8f773b"
   */
  packageId: string;
  /**
   * The TracePolicy shared object ID created by seal_policy::create_and_share.
   */
  policyObjectId: string;
  /**
   * Threshold: minimum key servers to reach for decryption.
   * Use 2 for independent 2-of-2, or 1 for committee.
   */
  threshold: number;
  /**
   * Seal key server configs. Defaults to SEAL_KEY_SERVERS_TESTNET.
   */
  serverConfigs?: Array<{
    objectId: string;
    weight: number;
    aggregatorUrl?: string;
    apiKeyName?: string;
    apiKey?: string;
  }>;
  /** Sui network for the Seal client. */
  network?: "testnet" | "mainnet";
}

export interface EncryptedSegmentMeta {
  /** The Seal package ID used for encryption. */
  sealPackageId: string;
  /** The TracePolicy object ID (key-id prefix). */
  policyObjectId: string;
  /** The per-segment nonce appended to the key-id (hex). */
  nonce: string;
  /** The full key-id used for encryption (hex): policyObjectId_bytes ++ nonce_bytes. */
  keyId: string;
}

/**
 * An encrypted trace segment: the JSONL bytes are encrypted; meta is public.
 * The hash-chain root is computed over these ciphertext bytes.
 */
export interface EncryptedSegment {
  /** BCS-serialized Seal EncryptedObject bytes (the ciphertext). */
  ciphertext: Uint8Array;
  /** Public metadata needed to reconstruct the key-id for decryption. */
  meta: EncryptedSegmentMeta;
}

// ---- Internal helpers ----

/**
 * Derive the Seal key-id for a segment:
 *   key_id = policyObjectId_bytes (32 bytes) ++ segmentFromSeq_bytes (8 bytes, big-endian)
 *
 * The policy object ID forms the prefix; the from_seq makes each segment unique.
 * This matches the check_policy prefix check in seal_policy.move.
 */
export function deriveSegmentKeyId(
  policyObjectId: string,
  fromSeq: number
): Uint8Array {
  // policyObjectId is a 32-byte Sui object ID (hex with 0x prefix)
  const policyBytes = fromHEX(policyObjectId);
  if (policyBytes.length !== 32) {
    throw new Error(
      `[seal] policyObjectId must be 32 bytes, got ${policyBytes.length}`
    );
  }
  // Encode fromSeq as 8 bytes big-endian
  const nonceBytes = new Uint8Array(8);
  const view = new DataView(nonceBytes.buffer);
  view.setBigUint64(0, BigInt(fromSeq), false); // big-endian
  const keyId = new Uint8Array(policyBytes.length + nonceBytes.length);
  keyId.set(policyBytes, 0);
  keyId.set(nonceBytes, policyBytes.length);
  return keyId;
}

/**
 * Create a SealClient for the given config.
 * Pinned to @mysten/seal@1.2.0 (see sdk/package.json).
 */
export function createSealClient(cfg: SealConfig): SealClient {
  const suiClient = new SuiClient({
    url: getFullnodeUrl(cfg.network ?? "testnet"),
  });
  const serverConfigs = cfg.serverConfigs ?? SEAL_KEY_SERVERS_TESTNET;
  return new SealClient({
    suiClient,
    serverConfigs,
    verifyKeyServers: false, // Performance: skip URL verification at call time.
  });
}

// ---- Encryption ----

/**
 * Encrypt a segment's JSONL bytes (UTF-8 string) using Seal.
 *
 * The key-id is derived from policyObjectId ++ fromSeq so each segment is unique.
 * Returns an EncryptedSegment whose ciphertext is the input to the hash chain.
 *
 * The body of each TraceEntry in the segment is REPLACED with the ciphertext
 * before hashing and Walrus publish. The seq/ts/kind/prev fields remain plaintext.
 */
export async function sealEncryptSegment(
  sealClient: SealClient,
  cfg: SealConfig,
  segmentJsonl: string,
  fromSeq: number
): Promise<EncryptedSegment> {
  const data = new TextEncoder().encode(segmentJsonl);
  const keyId = deriveSegmentKeyId(cfg.policyObjectId, fromSeq);
  const keyIdHex = Buffer.from(keyId).toString("hex");

  // Encrypt. threshold=2 means both independent servers must agree (or the
  // committee alone if using SEAL_COMMITTEE_TESTNET with threshold=1).
  const { encryptedObject } = await sealClient.encrypt({
    threshold: cfg.threshold,
    packageId: cfg.packageId,
    id: keyIdHex,
    data,
  });

  const nonceBytes = keyId.slice(32); // last 8 bytes
  return {
    ciphertext: encryptedObject,
    meta: {
      sealPackageId: cfg.packageId,
      policyObjectId: cfg.policyObjectId,
      nonce: Buffer.from(nonceBytes).toString("hex"),
      keyId: keyIdHex,
    },
  };
}

// ---- Decryption ----

/**
 * Decrypt an EncryptedSegment back to JSONL text.
 *
 * Requires:
 *   - A SessionKey initialized with the signer (trace owner or auditor).
 *   - The TracePolicy shared object must have the caller in its allowlist.
 *
 * The Move call tx invokes seal_policy::seal_approve with the key-id;
 * if the caller is not in the allowlist the Seal key server will reject.
 */
export async function sealDecryptSegment(
  sealClient: SealClient,
  suiClient: SuiClient,
  cfg: SealConfig,
  segment: EncryptedSegment,
  signer: Ed25519Keypair
): Promise<string> {
  // Build a SessionKey for this package.
  const suiAddress = signer.getPublicKey().toSuiAddress();
  const sessionKey = await SessionKey.create({
    address: suiAddress,
    packageId: cfg.packageId,
    ttlMin: 10,
    suiClient,
  });

  // Sign the session key message with the signer keypair.
  const message = sessionKey.getPersonalMessage();
  const { signature } = await signer.signPersonalMessage(message);
  sessionKey.setPersonalMessageSignature(signature);

  // Build the PTB that calls seal_approve.
  const tx = new Transaction();
  const keyIdBytes = Array.from(fromHEX(segment.meta.keyId)) as number[];
  tx.moveCall({
    target: `${cfg.packageId}::seal_policy::seal_approve`,
    arguments: [
      tx.pure.vector("u8", keyIdBytes),
      tx.object(cfg.policyObjectId),
    ],
  });
  const txBytes = await tx.build({ client: suiClient, onlyTransactionKind: true });

  // Decrypt.
  const decryptedBytes = await sealClient.decrypt({
    data: segment.ciphertext,
    sessionKey,
    txBytes,
  });

  return new TextDecoder("utf-8").decode(decryptedBytes);
}

// ---- Verify-over-ciphertext helpers ----

/**
 * Convert a JSONL trace segment to an encrypted-segment JSONL for Walrus storage.
 *
 * The returned string is a single-line JSON that encodes the ciphertext as a
 * base64 string alongside the public metadata. This is what gets published to
 * Walrus and what the hash chain runs over.
 *
 * Format (single JSON line):
 *   { "encrypted": true, "ciphertext": "<base64>", "meta": { ... } }
 *
 * On verify: fetch blob, see "encrypted": true, skip decryption, verify hash
 * chain normally over the ciphertext bytes (the hash was computed over this JSON).
 *
 * On decrypt: fetch blob, parse this JSON, call sealDecryptSegment(ciphertext).
 */
export function serializeEncryptedSegment(seg: EncryptedSegment): string {
  return JSON.stringify({
    encrypted: true,
    ciphertext: Buffer.from(seg.ciphertext).toString("base64"),
    meta: seg.meta,
  }) + "\n";
}

/**
 * Parse an encrypted segment blob (from serializeEncryptedSegment).
 * Returns null if the blob is not an encrypted segment.
 */
export function parseEncryptedSegmentBlob(
  blobText: string
): EncryptedSegment | null {
  const trimmed = blobText.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj["encrypted"] !== true) return null;
  const ciphertextB64 = obj["ciphertext"];
  const meta = obj["meta"];
  if (typeof ciphertextB64 !== "string" || typeof meta !== "object" || !meta) {
    return null;
  }
  const m = meta as Record<string, unknown>;
  return {
    ciphertext: Uint8Array.from(Buffer.from(ciphertextB64, "base64")),
    meta: {
      sealPackageId: String(m["sealPackageId"]),
      policyObjectId: String(m["policyObjectId"]),
      nonce: String(m["nonce"]),
      keyId: String(m["keyId"]),
    },
  };
}

/**
 * Check whether a Walrus blob text represents an encrypted segment.
 */
export function isEncryptedSegmentBlob(blobText: string): boolean {
  return parseEncryptedSegmentBlob(blobText) !== null;
}
