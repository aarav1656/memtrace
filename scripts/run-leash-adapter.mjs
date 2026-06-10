#!/usr/bin/env node
/**
 * Run the Leash adapter: poll Leash TradeProofReceipt events, map to MemTrace entries.
 *
 * Usage: node scripts/run-leash-adapter.mjs [--once]
 *   --once: run one poll cycle then exit (used for testing)
 *   (default): run until SIGINT/SIGTERM
 *
 * Reads env from .env: LEASH_ADAPTER_ANCHOR_ID, LEASH_ADAPTER_CAP_ID,
 * MEMTRACE_PACKAGE_ID, WALRUS_PUBLISHER, WALRUS_AGGREGATOR, WALRUS_EPOCHS,
 * SUI_NETWORK, SUI_KEY_INDEX.
 */
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ONCE = process.argv.includes("--once");

// Import the leash adapter from compiled dist
const { LeashAdapter, loadLeashAdapterConfigFromEnv } = await import(
  join(__dirname, "../adapters/leash/dist/index.js")
);

console.log("[run-leash-adapter] loading config from env...");
const cfg = loadLeashAdapterConfigFromEnv();
console.log(`[run-leash-adapter] anchorId: ${cfg.anchorId}`);
console.log(`[run-leash-adapter] network: ${cfg.network}`);

const adapter = new LeashAdapter(cfg);

if (ONCE) {
  // One poll cycle for testing
  await adapter.start();
  // Give it 5 seconds to poll then stop
  await new Promise((resolve) => setTimeout(resolve, 5000));
  const result = await adapter.stop();
  if (result) {
    console.log(`[run-leash-adapter] checkpoint: blobId=${result.blobId} digest=${result.digest}`);
  } else {
    console.log("[run-leash-adapter] no new data to checkpoint (may already be up to date)");
  }
  console.log("[run-leash-adapter] done (--once mode)");
  process.exit(0);
} else {
  // Long-running mode
  await adapter.start();
  console.log("[run-leash-adapter] running, press Ctrl+C to stop");

  const shutdown = async () => {
    console.log("\n[run-leash-adapter] shutting down...");
    const result = await adapter.stop();
    if (result) {
      console.log(`[run-leash-adapter] final checkpoint: blobId=${result.blobId} digest=${result.digest}`);
    }
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Keep the process alive: the poll timer inside LeashAdapter is unreffed
  // (allows graceful shutdown), so we need a separate ref'd timer here.
  // This is a dummy interval that just keeps Node.js running.
  const keepAlive = setInterval(() => {
    // heartbeat; actual polling is done by the adapter's internal timer
  }, 10_000);
  // This timer IS reffed (default), so Node stays alive until shutdown() clears it.
  process.on("beforeExit", () => clearInterval(keepAlive));
}
