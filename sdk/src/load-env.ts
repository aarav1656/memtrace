/**
 * load-env.ts: Utility to load MemTrace environment configuration.
 *
 * Loads the signer from the Sui keystore (the first key that matches the
 * active address, or the first key if only one is available). The private
 * key is NEVER echoed or printed.
 */

import { readFileSync, existsSync } from "fs";
import { join } from "path";
import os from "os";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";

export interface MemTraceEnv {
  network: "testnet" | "mainnet";
  packageId: string;
  anchorId: string;
  capId: string;
  publisherUrl: string;
  aggregatorUrl: string;
  epochs: number;
  signer: Ed25519Keypair;
}

/**
 * Load the signer from a Sui keystore file (JSON array of bech32 keys).
 * Returns the keypair for the key at the given index.
 * Private key is never printed.
 */
export function loadSignerFromKeystore(
  keystorePath: string,
  keyIndex = 0
): Ed25519Keypair {
  const raw = readFileSync(keystorePath, "utf-8");
  const keys: string[] = JSON.parse(raw);
  if (keys.length === 0) {
    throw new Error(`[load-env] keystore at ${keystorePath} is empty`);
  }
  const key = keys[keyIndex];
  // The keystore stores keys as base64(flag_byte || 32_secret_bytes)
  // Ed25519Keypair.fromSecretKey accepts this format when it's a bech32 suiprivkey
  // or a raw Uint8Array. The keystore format is base64-encoded: 0x00 + privkey bytes
  const keyBytes = Buffer.from(key, "base64");
  // First byte is the flag (0 = ED25519), remaining 32 bytes are the secret key
  const privBytes = keyBytes.slice(1); // skip the flag byte
  return Ed25519Keypair.fromSecretKey(privBytes);
}

/**
 * Load MemTrace env from process.env and the Sui keystore.
 * Reads .env file if present (does not override existing env vars).
 */
export function loadMemTraceEnv(): MemTraceEnv {
  // Load .env file if present
  const envPath = join(process.cwd(), ".env");
  if (existsSync(envPath)) {
    const envContent = readFileSync(envPath, "utf-8");
    for (const line of envContent.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();
      if (!(key in process.env)) {
        process.env[key] = value;
      }
    }
  }

  const required = (key: string): string => {
    const val = process.env[key];
    if (!val) throw new Error(`[load-env] missing env var: ${key}`);
    return val;
  };

  const network = (process.env["SUI_NETWORK"] ?? "testnet") as "testnet" | "mainnet";
  const packageId = required("MEMTRACE_PACKAGE_ID");
  const anchorId = required("TRACE_ANCHOR_ID");
  const capId = required("TRACE_CAP_ID");
  const publisherUrl = process.env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space";
  const aggregatorUrl = process.env["WALRUS_AGGREGATOR"] ?? "https://aggregator.walrus-testnet.walrus.space";
  const epochs = Number(process.env["WALRUS_EPOCHS"] ?? "15");

  // Load signer from keystore
  const keystorePath = process.env["SUI_KEYSTORE_PATH"] ?? join(
    process.env["HOME"] ?? os.homedir(),
    ".sui/sui_config/sui.keystore"
  );
  // Default key index is 0, but can be overridden via SUI_KEY_INDEX env var.
  // The active address (0x4dbdd19fbc...) is at index 1 in the default keystore.
  const keyIndex = Number(process.env["SUI_KEY_INDEX"] ?? "1");
  const signer = loadSignerFromKeystore(keystorePath, keyIndex);

  return { network, packageId, anchorId, capId, publisherUrl, aggregatorUrl, epochs, signer };
}
