/**
 * tamper-demo.ts: Tamper detection demo for ArtifactChain.
 *
 * Creates a forged artifact input entry referencing a real blobId from C1
 * but with a mutated contentHash (simulating an attacker substituting data).
 * This entry is checkpointed to a new anchor (C-tamper).
 * Running `memtrace lineage --anchor C-tamper` then detects the broken edge.
 *
 * Arguments (all via env vars set by artifact-pipeline.sh):
 *   CTAMPER_ANCHOR_ID  CTAMPER_CAP_ID  C1_BLOB  TAMPERED_HASH
 *   C1_ANCHOR  C1_SEQ  MEMTRACE_PACKAGE_ID  SUI_NETWORK
 *   WALRUS_PUBLISHER  WALRUS_AGGREGATOR  WALRUS_EPOCHS
 *   SUI_KEYSTORE_PATH  SUI_KEY_INDEX
 *
 * Stdout (last line, JSON): { anchorId, seq, checkpointBlob, digest }
 */

import { readFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { SuiClient, getFullnodeUrl } from "@mysten/sui/client";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { TraceSession, walrusPublish, readAnchor, GENESIS_PREV } from "@memtrace/core";
import type { WalrusConfig, AnchorConfig } from "@memtrace/core";

function loadEnvFile(dir?: string): void {
  const envPath = join(dir ?? process.cwd(), ".env");
  if (!existsSync(envPath)) return;
  const lines = readFileSync(envPath, "utf-8").split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const k = trimmed.slice(0, eqIdx).trim();
    const v = trimmed.slice(eqIdx + 1).trim();
    if (!(k in process.env)) process.env[k] = v;
  }
}

function loadSigner(keystorePath: string, keyIndex: number): Ed25519Keypair {
  const raw = readFileSync(keystorePath, "utf-8");
  const keys: string[] = JSON.parse(raw);
  const key = keys[keyIndex];
  const keyBytes = Buffer.from(key, "base64");
  const privBytes = keyBytes.slice(1);
  return Ed25519Keypair.fromSecretKey(privBytes);
}

async function main(): Promise<void> {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
  loadEnvFile(repoRoot);

  const anchorId = process.env["CTAMPER_ANCHOR_ID"]!;
  const capId = process.env["CTAMPER_CAP_ID"]!;
  const packageId = process.env["MEMTRACE_PACKAGE_ID"]!;
  const blobId = process.env["C1_BLOB"]!;
  const tamperedHash = process.env["TAMPERED_HASH"]!;
  const c1AnchorId = process.env["C1_ANCHOR"]!;
  const c1Seq = Number(process.env["C1_SEQ"]!);
  const network = (process.env["SUI_NETWORK"] ?? "testnet") as "testnet" | "mainnet";
  const publisherUrl = process.env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space";
  const aggregatorUrl = process.env["WALRUS_AGGREGATOR"] ?? "https://aggregator.walrus-testnet.walrus.space";
  const epochs = Number(process.env["WALRUS_EPOCHS"] ?? "15");
  const keystorePath = process.env["SUI_KEYSTORE_PATH"] ??
    join(process.env["HOME"] ?? "/root", ".sui/sui_config/sui.keystore");
  const keyIndex = Number(process.env["SUI_KEY_INDEX"] ?? "1");

  if (!anchorId || !capId || !packageId || !blobId || !tamperedHash || !c1AnchorId) {
    throw new Error("[tamper-demo] missing required env vars");
  }

  const signer = loadSigner(keystorePath, keyIndex);
  const suiClient = new SuiClient({ url: getFullnodeUrl(network) });
  const walrusCfg: WalrusConfig = { publisherUrl, aggregatorUrl, epochs };
  const anchorCfg: AnchorConfig = { network, packageId, anchorId, capId, signer };

  const anchorState = await readAnchor(suiClient, anchorId);
  const initialSeq = anchorState.entryCount;
  const lastHash = anchorState.rootHash === "" ? GENESIS_PREV : anchorState.rootHash;

  const session = new TraceSession({
    anchorCfg, walrusCfg, suiClient,
    session: `s-tamper-${Date.now()}`,
    initialSeq, lastAnchoredHash: lastHash,
    spillPath: `/tmp/memtrace-ctamper-spill.jsonl`,
  });

  // Forge the input artifact: real blobId but TAMPERED contentHash
  console.error(`[tamper-demo] forging artifact entry: blobId=${blobId.slice(0, 16)}... tamperedHash=${tamperedHash.slice(0, 16)}...`);
  session.append("artifact", {
    role: "input",
    blobId,
    contentHash: tamperedHash,
    producedByAnchor: c1AnchorId,
    producedBySeq: c1Seq,
    label: "sui-price-history",
  });

  // Publish a small dummy output blob so the checkpoint has real content
  const dummyBytes = new TextEncoder().encode(
    JSON.stringify({ note: "tamper-demo output", tampered: true })
  );
  const dummyBlobId = await walrusPublish(walrusCfg, dummyBytes);
  session.append("artifact", {
    role: "output",
    blobId: dummyBlobId,
    contentHash: "a".repeat(64),
    label: "tampered-output",
  });

  const cp = await session.checkpoint();
  if (!cp) {
    throw new Error("[tamper-demo] checkpoint failed");
  }

  console.error(`[tamper-demo] checkpointed: blob=${cp.blobId} digest=${cp.digest}`);
  console.log(JSON.stringify({ anchorId, seq: initialSeq, checkpointBlob: cp.blobId, digest: cp.digest }));
}

main().catch((err) => {
  console.error("[tamper-demo] fatal:", err);
  process.exit(1);
});
