/**
 * collector.ts: Pipeline stage 1 - data collector agent.
 *
 * Fetches real SUI price history from CoinGecko public API (no key required),
 * publishes the dataset as a Walrus blob, then logs an artifact output entry
 * to its trace anchor (C1).
 *
 * Exit codes:
 *   0 = success
 *   1 = fatal error
 *
 * Stdout (last line, JSON): { anchorId, blobId, contentHash, seq, digest }
 *   so the pipeline script can pass these to the next stage.
 *
 * Honest claim: proves blob identity and data-collection provenance; does NOT
 * prove the collected data is accurate or complete.
 */

import { readFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { SuiClient, getFullnodeUrl } from "@mysten/sui/client";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { TraceSession } from "@memtrace/core";
import { walrusPublish } from "@memtrace/core";
import { logArtifact } from "@memtrace/core";
import { submitCheckpoint, readAnchor } from "@memtrace/core";
import type { WalrusConfig, AnchorConfig } from "@memtrace/core";
import { GENESIS_PREV } from "@memtrace/core";

// ──────────────────────────────────────────────────────────────────────────────
// Config from env
// ──────────────────────────────────────────────────────────────────────────────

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
  if (keys.length === 0) throw new Error("[collector] keystore is empty");
  const key = keys[keyIndex];
  const keyBytes = Buffer.from(key, "base64");
  const privBytes = keyBytes.slice(1);
  return Ed25519Keypair.fromSecretKey(privBytes);
}

async function main(): Promise<void> {
  // Load .env from repo root: demo/dist/pipeline/ -> demo/dist/ -> demo/ -> repo-root/
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
  loadEnvFile(repoRoot);

  const network = (process.env["SUI_NETWORK"] ?? "testnet") as "testnet" | "mainnet";
  const packageId = process.env["MEMTRACE_PACKAGE_ID"]!;
  const anchorId = process.env["C1_ANCHOR_ID"]!;
  const capId = process.env["C1_CAP_ID"]!;
  const publisherUrl = process.env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space";
  const aggregatorUrl = process.env["WALRUS_AGGREGATOR"] ?? "https://aggregator.walrus-testnet.walrus.space";
  const epochs = Number(process.env["WALRUS_EPOCHS"] ?? "15");
  const keystorePath = process.env["SUI_KEYSTORE_PATH"] ??
    join(process.env["HOME"] ?? "/root", ".sui/sui_config/sui.keystore");
  const keyIndex = Number(process.env["SUI_KEY_INDEX"] ?? "1");

  if (!anchorId || !capId || !packageId) {
    throw new Error("[collector] C1_ANCHOR_ID, C1_CAP_ID, MEMTRACE_PACKAGE_ID must be set");
  }

  const signer = loadSigner(keystorePath, keyIndex);
  const suiClient = new SuiClient({ url: getFullnodeUrl(network) });

  const walrusCfg: WalrusConfig = { publisherUrl, aggregatorUrl, epochs };
  const anchorCfg: AnchorConfig = { network, packageId, anchorId, capId, signer };

  // ──────────────────────────────────────────────────────────────────────────
  // Fetch real SUI price data from CoinGecko (free public API, no key needed)
  // ──────────────────────────────────────────────────────────────────────────
  console.error("[collector] fetching SUI/USD price history from CoinGecko...");

  const cgUrl =
    "https://api.coingecko.com/api/v3/coins/sui/market_chart?vs_currency=usd&days=1&interval=hourly";

  const resp = await fetch(cgUrl, {
    headers: { Accept: "application/json" },
  });

  if (!resp.ok) {
    throw new Error(`[collector] CoinGecko fetch failed: HTTP ${resp.status}`);
  }

  const data = (await resp.json()) as { prices: [number, number][] };
  const prices = data.prices ?? [];
  console.error(`[collector] fetched ${prices.length} price points`);

  const dataset = {
    source: "coingecko",
    asset: "SUI",
    currency: "USD",
    fetchedAt: new Date().toISOString(),
    pointCount: prices.length,
    prices,
  };
  const datasetBytes = new TextEncoder().encode(JSON.stringify(dataset, null, 2));

  // ──────────────────────────────────────────────────────────────────────────
  // Read anchor state to continue chain
  // ──────────────────────────────────────────────────────────────────────────
  const anchorState = await readAnchor(suiClient, anchorId);
  const initialSeq = anchorState.entryCount;
  const lastHash = anchorState.rootHash === "" ? GENESIS_PREV : anchorState.rootHash;

  const session = new TraceSession({
    anchorCfg,
    walrusCfg,
    suiClient,
    session: `s-collector-${Date.now()}`,
    initialSeq,
    lastAnchoredHash: lastHash,
    spillPath: `/tmp/memtrace-c1-spill.jsonl`,
  });

  // Log collection start
  session.append("action", {
    action: "fetch_price_data",
    source: "coingecko",
    asset: "SUI",
    pointCount: prices.length,
  });

  // Publish dataset + log artifact output
  const artifactEntry = await logArtifact(session, walrusCfg, {
    role: "output",
    bytes: datasetBytes,
    label: "sui-price-history",
  });

  // Log a summary for the trace
  session.append("observation", {
    priceMin: Math.min(...prices.map((p) => p[1])).toFixed(4),
    priceMax: Math.max(...prices.map((p) => p[1])).toFixed(4),
    priceLatest: prices[prices.length - 1]?.[1]?.toFixed(4) ?? "n/a",
  });

  // Checkpoint: Walrus publish + Sui anchor tx
  const checkpointResult = await session.checkpoint();
  if (!checkpointResult) {
    throw new Error("[collector] checkpoint failed");
  }

  console.error(`[collector] checkpoint done: blob=${checkpointResult.blobId} digest=${checkpointResult.digest}`);

  // Output JSON for the pipeline script to consume
  const artifactBody = artifactEntry.body as Record<string, unknown>;
  const output = {
    anchorId,
    blobId: artifactBody["blobId"] as string,
    contentHash: artifactBody["contentHash"] as string,
    seq: artifactEntry.seq,
    checkpointBlob: checkpointResult.blobId,
    digest: checkpointResult.digest,
  };

  console.log(JSON.stringify(output));
}

main().catch((err) => {
  console.error("[collector] fatal:", err);
  process.exit(1);
});
