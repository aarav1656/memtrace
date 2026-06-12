/**
 * reporter.ts: Pipeline stage 3 - report generator agent.
 *
 * Reads the analyzer's summary blob (verifying contentHash), writes a markdown
 * report blob, logs input + output artifact entries to C3, then checkpoints.
 *
 * Inputs from argv:
 *   --from-json <JSON>   produced by analyzer's stdout last line
 *   --c2-anchor <id>     C2 anchor ID (for producedByAnchor reference)
 *
 * Stdout (last line, JSON): { anchorId, blobId, contentHash, seq, digest }
 *
 * Honest claim: proves the report was derived from the analyzer's exact bytes;
 * does NOT prove the conclusions in the report are correct.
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
  const c2AnchorIdx = args.indexOf("--c2-anchor");

  if (fromJsonIdx === -1 || c2AnchorIdx === -1) {
    throw new Error("[reporter] --from-json and --c2-anchor are required");
  }

  const fromJson = JSON.parse(args[fromJsonIdx + 1]) as {
    blobId: string;
    contentHash: string;
    seq: number;
    anchorId: string;
  };
  const c2AnchorId = args[c2AnchorIdx + 1];

  const network = (process.env["SUI_NETWORK"] ?? "testnet") as "testnet" | "mainnet";
  const packageId = process.env["MEMTRACE_PACKAGE_ID"]!;
  const anchorId = process.env["C3_ANCHOR_ID"]!;
  const capId = process.env["C3_CAP_ID"]!;
  const publisherUrl = process.env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space";
  const aggregatorUrl = process.env["WALRUS_AGGREGATOR"] ?? "https://aggregator.walrus-testnet.walrus.space";
  const epochs = Number(process.env["WALRUS_EPOCHS"] ?? "15");
  const keystorePath = process.env["SUI_KEYSTORE_PATH"] ??
    join(process.env["HOME"] ?? "/root", ".sui/sui_config/sui.keystore");
  const keyIndex = Number(process.env["SUI_KEY_INDEX"] ?? "1");

  if (!anchorId || !capId || !packageId) {
    throw new Error("[reporter] C3_ANCHOR_ID, C3_CAP_ID, MEMTRACE_PACKAGE_ID must be set");
  }

  const signer = loadSigner(keystorePath, keyIndex);
  const suiClient = new SuiClient({ url: getFullnodeUrl(network) });
  const walrusCfg: WalrusConfig = { publisherUrl, aggregatorUrl, epochs };
  const anchorCfg: AnchorConfig = { network, packageId, anchorId, capId, signer };

  const anchorState = await readAnchor(suiClient, anchorId);
  const initialSeq = anchorState.entryCount;
  const lastHash = anchorState.rootHash === "" ? GENESIS_PREV : anchorState.rootHash;

  const session = new TraceSession({
    anchorCfg,
    walrusCfg,
    suiClient,
    session: `s-reporter-${Date.now()}`,
    initialSeq,
    lastAnchoredHash: lastHash,
    spillPath: `/tmp/memtrace-c3-spill.jsonl`,
  });

  // Log INPUT artifact: fetch + verify
  console.error(`[reporter] reading and verifying input blob=${fromJson.blobId.slice(0, 16)}...`);
  const inputEntry = await logArtifact(session, walrusCfg, {
    role: "input",
    blobId: fromJson.blobId,
    producedBy: { anchorId: c2AnchorId, seq: fromJson.seq },
    label: "sui-price-summary",
  });

  // Fetch the summary blob and read it
  const summaryBytes = await walrusFetch(walrusCfg, fromJson.blobId);
  const summary = JSON.parse(new TextDecoder().decode(summaryBytes)) as {
    asset: string;
    analyzedAt: string;
    priceMin: number;
    priceMax: number;
    priceMean: number;
    priceStddev: number;
    priceLatest: number;
    change24hPct: number;
    pointCount: number;
    sourceBlobId: string;
  };

  // Build a markdown report
  const inputBody = inputEntry.body as Record<string, unknown>;
  const verifiedHash = String(inputBody["contentHash"]);

  const reportMd = [
    `# SUI Price Report`,
    ``,
    `**Generated by:** MemTrace ArtifactChain reporter`,
    `**Analyzed at:** ${summary.analyzedAt}`,
    `**Asset:** ${summary.asset}/USD`,
    ``,
    `## Price Statistics (last 24h)`,
    ``,
    `| Metric | Value |`,
    `|--------|-------|`,
    `| Latest Price | $${summary.priceLatest.toFixed(4)} |`,
    `| 24h Change | ${summary.change24hPct.toFixed(2)}% |`,
    `| Min | $${summary.priceMin.toFixed(4)} |`,
    `| Max | $${summary.priceMax.toFixed(4)} |`,
    `| Mean | $${summary.priceMean.toFixed(4)} |`,
    `| Std Dev | $${summary.priceStddev.toFixed(4)} |`,
    `| Data Points | ${summary.pointCount} |`,
    ``,
    `## Provenance`,
    ``,
    `This report was generated from a verifiable artifact pipeline anchored on Sui testnet.`,
    ``,
    `- Source data blob: \`${summary.sourceBlobId}\``,
    `- Summary blob (this stage's input): \`${fromJson.blobId}\``,
    `- Input blob sha256: \`${verifiedHash}\``,
    ``,
    `MemTrace proves blob identity across stages; it does not prove data quality.`,
    ``,
  ].join("\n");

  console.error(`[reporter] generated report (${reportMd.length} bytes)`);

  // Log OUTPUT artifact
  const reportBytes = new TextEncoder().encode(reportMd);
  const outputEntry = await logArtifact(session, walrusCfg, {
    role: "output",
    bytes: reportBytes,
    label: "sui-price-report-md",
  });

  // Checkpoint
  const checkpointResult = await session.checkpoint();
  if (!checkpointResult) {
    throw new Error("[reporter] checkpoint failed");
  }

  console.error(`[reporter] checkpoint done: blob=${checkpointResult.blobId} digest=${checkpointResult.digest}`);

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
  console.error("[reporter] fatal:", err);
  process.exit(1);
});
