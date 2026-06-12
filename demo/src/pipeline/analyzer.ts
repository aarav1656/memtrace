/**
 * analyzer.ts: Pipeline stage 2 - data analyzer agent.
 *
 * Reads the collector's output blob from Walrus (verifying contentHash),
 * computes summary statistics on the SUI price data, publishes the summary
 * as a new Walrus blob, then logs input + output artifact entries to C2.
 *
 * Inputs from argv (JSON parsed):
 *   --from-json <JSON>  produced by collector's stdout last line
 *   --c1-anchor <id>    C1 anchor ID (for producedByAnchor reference)
 *
 * Stdout (last line, JSON): { anchorId, blobId, contentHash, seq, digest }
 *
 * Honest claim: proves summary was derived from the exact bytes the collector
 * published; does NOT prove the summary is statistically meaningful.
 */

import { readFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { SuiClient, getFullnodeUrl } from "@mysten/sui/client";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { TraceSession } from "@memtrace/core";
import { walrusFetch } from "@memtrace/core";
import { logArtifact } from "@memtrace/core";
import { readAnchor } from "@memtrace/core";
import type { WalrusConfig, AnchorConfig } from "@memtrace/core";
import { GENESIS_PREV } from "@memtrace/core";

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

  const args = process.argv.slice(2);
  const fromJsonIdx = args.indexOf("--from-json");
  const c1AnchorIdx = args.indexOf("--c1-anchor");

  if (fromJsonIdx === -1 || c1AnchorIdx === -1) {
    throw new Error("[analyzer] --from-json and --c1-anchor are required");
  }

  const fromJson = JSON.parse(args[fromJsonIdx + 1]) as {
    blobId: string;
    contentHash: string;
    seq: number;
    anchorId: string;
  };
  const c1AnchorId = args[c1AnchorIdx + 1];

  const network = (process.env["SUI_NETWORK"] ?? "testnet") as "testnet" | "mainnet";
  const packageId = process.env["MEMTRACE_PACKAGE_ID"]!;
  const anchorId = process.env["C2_ANCHOR_ID"]!;
  const capId = process.env["C2_CAP_ID"]!;
  const publisherUrl = process.env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space";
  const aggregatorUrl = process.env["WALRUS_AGGREGATOR"] ?? "https://aggregator.walrus-testnet.walrus.space";
  const epochs = Number(process.env["WALRUS_EPOCHS"] ?? "15");
  const keystorePath = process.env["SUI_KEYSTORE_PATH"] ??
    join(process.env["HOME"] ?? "/root", ".sui/sui_config/sui.keystore");
  const keyIndex = Number(process.env["SUI_KEY_INDEX"] ?? "1");

  if (!anchorId || !capId || !packageId) {
    throw new Error("[analyzer] C2_ANCHOR_ID, C2_CAP_ID, MEMTRACE_PACKAGE_ID must be set");
  }

  const signer = loadSigner(keystorePath, keyIndex);
  const suiClient = new SuiClient({ url: getFullnodeUrl(network) });
  const walrusCfg: WalrusConfig = { publisherUrl, aggregatorUrl, epochs };
  const anchorCfg: AnchorConfig = { network, packageId, anchorId, capId, signer };

  // ──────────────────────────────────────────────────────────────────────────
  // Read anchor state and build session
  // ──────────────────────────────────────────────────────────────────────────
  const anchorState = await readAnchor(suiClient, anchorId);
  const initialSeq = anchorState.entryCount;
  const lastHash = anchorState.rootHash === "" ? GENESIS_PREV : anchorState.rootHash;

  const session = new TraceSession({
    anchorCfg,
    walrusCfg,
    suiClient,
    session: `s-analyzer-${Date.now()}`,
    initialSeq,
    lastAnchoredHash: lastHash,
    spillPath: `/tmp/memtrace-c2-spill.jsonl`,
  });

  // Log INPUT artifact: fetch blob from Walrus, verify hash
  console.error(`[analyzer] reading and verifying input blob=${fromJson.blobId.slice(0, 16)}...`);
  const inputEntry = await logArtifact(session, walrusCfg, {
    role: "input",
    blobId: fromJson.blobId,
    producedBy: { anchorId: c1AnchorId, seq: fromJson.seq },
    label: "sui-price-history",
  });

  // Parse the dataset and compute stats
  const inputBody = inputEntry.body as Record<string, unknown>;
  console.error(`[analyzer] input contentHash=${String(inputBody["contentHash"]).slice(0, 16)}...`);

  const rawBytes = await walrusFetch(walrusCfg, fromJson.blobId);
  const dataset = JSON.parse(new TextDecoder().decode(rawBytes)) as {
    prices: [number, number][];
    asset: string;
    fetchedAt: string;
  };

  const prices = dataset.prices.map((p) => p[1]);
  const mean = prices.reduce((a, b) => a + b, 0) / prices.length;
  const variance = prices.reduce((a, b) => a + (b - mean) ** 2, 0) / prices.length;
  const stddev = Math.sqrt(variance);
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const latest = prices[prices.length - 1];
  const oldest = prices[0];
  const change24h = ((latest - oldest) / oldest) * 100;

  const summary = {
    asset: dataset.asset,
    sourceDataFetchedAt: dataset.fetchedAt,
    analyzedAt: new Date().toISOString(),
    pointCount: prices.length,
    priceMin: min,
    priceMax: max,
    priceMean: mean,
    priceStddev: stddev,
    priceLatest: latest,
    change24hPct: change24h,
    sourceBlobId: fromJson.blobId,
    sourceContentHash: fromJson.contentHash,
  };

  console.error(
    `[analyzer] computed stats: mean=$${mean.toFixed(4)} stddev=${stddev.toFixed(4)} change24h=${change24h.toFixed(2)}%`
  );

  // Log OUTPUT artifact: publish summary blob
  const summaryBytes = new TextEncoder().encode(JSON.stringify(summary, null, 2));
  const outputEntry = await logArtifact(session, walrusCfg, {
    role: "output",
    bytes: summaryBytes,
    label: "sui-price-summary",
  });

  // Checkpoint
  const checkpointResult = await session.checkpoint();
  if (!checkpointResult) {
    throw new Error("[analyzer] checkpoint failed");
  }

  console.error(`[analyzer] checkpoint done: blob=${checkpointResult.blobId} digest=${checkpointResult.digest}`);

  const outputBody = outputEntry.body as Record<string, unknown>;
  const output = {
    anchorId,
    blobId: outputBody["blobId"] as string,
    contentHash: outputBody["contentHash"] as string,
    seq: outputEntry.seq,
    checkpointBlob: checkpointResult.blobId,
    digest: checkpointResult.digest,
  };

  console.log(JSON.stringify(output));
}

main().catch((err) => {
  console.error("[analyzer] fatal:", err);
  process.exit(1);
});
