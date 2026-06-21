/**
 * demo/showcase-agent.ts: SUI market-watch agent.
 *
 * Every ~60s cycle:
 *   1. Fetches SUI/USD price + 24h change from CoinGecko (no API key needed).
 *   2. Fetches latest Sui network checkpoint number via JSON-RPC.
 *   3. Appends `observation` entries per PRD 4.1 semantic body conventions.
 *   4. Runs SMA-5 vs SMA-20 crossover + volatility band strategy on rolling
 *      price window. Appends `decision` entries with reason strings generated
 *      from actual numbers, never canned text.
 *   5. On threshold crossings appends `action` entries; on fetch failures
 *      appends `error` entries and keeps running.
 *   6. Saves `state` snapshots every 5 minutes so resume restores mid-stream.
 *   7. Creates its own fresh anchor (agent-id "sui-market-watch") on startup
 *      if SHOWCASE_ANCHOR_ID is not set; records IDs in deployment.json.
 *
 * Run: node demo/dist/showcase-agent.js
 * Or:  node scripts/run-showcase.sh (supervised)
 */

import { readFileSync, writeFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import os from "os";
import { fileURLToPath } from "url";
import { MemTrace, MemWalBridge } from "@memtrace/core";
import { loadSignerFromKeystore, renewIfNeeded } from "@memtrace/core";
import { SuiClient, getFullnodeUrl } from "@mysten/sui/client";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";

// ─── Paths ────────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "../..");
const DEPLOYMENT_PATH = join(REPO_ROOT, "deployment.json");
const ENV_PATH = join(REPO_ROOT, ".env");
const SUI_CLOCK = "0x6";

// ─── Env loader ───────────────────────────────────────────────────────────────

function loadEnv(): void {
  if (!existsSync(ENV_PATH)) return;
  for (const line of readFileSync(ENV_PATH, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    if (!(k in process.env)) process.env[k] = v;
  }
}

// ─── Strategy state ───────────────────────────────────────────────────────────

interface StrategyState {
  prices: number[];          // rolling window, most recent last
  lastSignal: string;        // "none" | "alert_uptrend" | "alert_downtrend" | "widen_band"
  lastSma5: number;
  lastSma20: number;
  lastCrossoverAt: number;   // unix ms of last crossover event
}

function emptyState(): StrategyState {
  return {
    prices: [],
    lastSignal: "none",
    lastSma5: 0,
    lastSma20: 0,
    lastCrossoverAt: 0,
  };
}

function sma(prices: number[], n: number): number {
  if (prices.length < n) return 0;
  const window = prices.slice(-n);
  return window.reduce((a, b) => a + b, 0) / n;
}

/** Compute absolute average deviation of last N prices (proxy for realized volatility). */
function avgDeviation(prices: number[], n: number): number {
  if (prices.length < n) return 0;
  const window = prices.slice(-n);
  const mean = window.reduce((a, b) => a + b, 0) / n;
  return window.reduce((acc, p) => acc + Math.abs(p - mean), 0) / n;
}

interface Decision {
  action: "hold" | "alert_uptrend" | "alert_downtrend" | "widen_band";
  reason: string;
  confidence: number;
  inputs: {
    price: number;
    sma5: number;
    sma20: number;
    vol24h: number;
    avgDev: number;
    windowSize: number;
  };
}

const VOL_BAND_THRESHOLD = 4.0; // percent; widen_band if |24h change| > this
const CROSSOVER_COOLDOWN_MS = 120_000; // 2 min between crossover alerts

function runStrategy(state: StrategyState, price: number, change24h: number): Decision {
  // Add new price to window, keep last 20
  state.prices = [...state.prices, price].slice(-20);
  const windowSize = state.prices.length;
  const vol24h = Math.abs(change24h);

  const currentSma5 = sma(state.prices, 5);
  const currentSma20 = sma(state.prices, 20);
  const avgDev = avgDeviation(state.prices, Math.min(5, windowSize));

  const now = Date.now();
  const cooldownOk = now - state.lastCrossoverAt > CROSSOVER_COOLDOWN_MS;

  let action: Decision["action"] = "hold";
  let reason: string;
  let confidence: number;

  // Not enough data yet for full crossover analysis
  if (windowSize < 5) {
    reason = `accumulating data: ${windowSize}/5 minimum samples; price at $${price.toFixed(4)}`;
    confidence = 0.1;
  } else if (vol24h > VOL_BAND_THRESHOLD) {
    // Volatility is elevated; widening tracking band takes priority
    action = "widen_band";
    const excessVol = (vol24h - VOL_BAND_THRESHOLD).toFixed(2);
    reason = `24h vol ${vol24h.toFixed(2)}% exceeds ${VOL_BAND_THRESHOLD}% band by ${excessVol}pp; avg local deviation $${avgDev.toFixed(5)}; widening band to avoid noise-triggered alerts`;
    confidence = Math.min(0.95, 0.5 + (vol24h - VOL_BAND_THRESHOLD) / 10);
  } else if (windowSize < 20) {
    // Have SMA-5 but not SMA-20 yet; use price vs SMA-5 as simpler signal
    const gap = ((price - currentSma5) / currentSma5) * 100;
    if (gap > 0.5 && cooldownOk) {
      action = "alert_uptrend";
      reason = `price $${price.toFixed(4)} is ${gap.toFixed(2)}% above SMA-5 $${currentSma5.toFixed(4)} (SMA-20 not ready; window ${windowSize}/20)`;
      confidence = Math.min(0.7, gap / 5);
    } else if (gap < -0.5 && cooldownOk) {
      action = "alert_downtrend";
      reason = `price $${price.toFixed(4)} is ${Math.abs(gap).toFixed(2)}% below SMA-5 $${currentSma5.toFixed(4)} (SMA-20 not ready; window ${windowSize}/20)`;
      confidence = Math.min(0.7, Math.abs(gap) / 5);
    } else {
      reason = `price $${price.toFixed(4)} within 0.5% of SMA-5 $${currentSma5.toFixed(4)}; 24h change ${change24h.toFixed(2)}%; holding`;
      confidence = 0.6;
    }
  } else {
    // Full SMA crossover analysis available
    const prevSma5 = state.lastSma5;
    const prevSma20 = state.lastSma20;
    const crossedUp = prevSma5 <= prevSma20 && currentSma5 > currentSma20;
    const crossedDown = prevSma5 >= prevSma20 && currentSma5 < currentSma20;
    const spread = ((currentSma5 - currentSma20) / currentSma20) * 100;

    if (crossedUp && cooldownOk) {
      action = "alert_uptrend";
      reason = `SMA-5 $${currentSma5.toFixed(4)} crossed ABOVE SMA-20 $${currentSma20.toFixed(4)} (spread +${spread.toFixed(3)}%); 24h change ${change24h.toFixed(2)}%; bullish crossover signal`;
      confidence = Math.min(0.9, 0.5 + Math.abs(spread) / 2);
      state.lastCrossoverAt = now;
    } else if (crossedDown && cooldownOk) {
      action = "alert_downtrend";
      reason = `SMA-5 $${currentSma5.toFixed(4)} crossed BELOW SMA-20 $${currentSma20.toFixed(4)} (spread ${spread.toFixed(3)}%); 24h change ${change24h.toFixed(2)}%; bearish crossover signal`;
      confidence = Math.min(0.9, 0.5 + Math.abs(spread) / 2);
      state.lastCrossoverAt = now;
    } else {
      const spreadDir = spread > 0 ? "above" : "below";
      reason = `SMA-5 $${currentSma5.toFixed(4)} ${spread.toFixed(3)}% ${spreadDir} SMA-20 $${currentSma20.toFixed(4)}; no crossover; 24h change ${change24h.toFixed(2)}%; holding position`;
      confidence = 0.5 + Math.min(0.3, Math.abs(spread) / 10);
    }
  }

  // Update state
  state.lastSma5 = currentSma5;
  state.lastSma20 = currentSma20;
  state.lastSignal = action;

  return {
    action,
    reason,
    confidence,
    inputs: {
      price,
      sma5: currentSma5,
      sma20: currentSma20,
      vol24h,
      avgDev,
      windowSize,
    },
  };
}

// ─── Data fetching ────────────────────────────────────────────────────────────

interface PriceData {
  price: number;
  change24h: number;
}

async function fetchSuiPrice(retries = 3): Promise<PriceData> {
  const url = "https://api.coingecko.com/api/v3/simple/price?ids=sui&vs_currencies=usd&include_24hr_change=true";
  let lastErr: Error = new Error("no attempts made");
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      if (attempt > 0) {
        await sleep(2000 * attempt); // exponential-ish backoff
      }
      const resp = await fetchWithTimeout(url, {}, 10_000);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
      }
      const json = await resp.json() as { sui?: { usd?: number; usd_24h_change?: number } };
      const price = json?.sui?.usd;
      const change24h = json?.sui?.usd_24h_change;
      if (typeof price !== "number" || typeof change24h !== "number") {
        throw new Error(`unexpected response shape: ${JSON.stringify(json)}`);
      }
      return { price, change24h };
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      console.error(`[showcase-agent] CoinGecko fetch attempt ${attempt + 1} failed:`, lastErr.message);
    }
  }
  throw lastErr;
}

interface NetworkStats {
  totalTxBlocks: bigint;
  latestCheckpoint: bigint;
}

async function fetchSuiNetworkStats(suiRpcUrl: string, retries = 3): Promise<NetworkStats> {
  let lastErr: Error = new Error("no attempts made");
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      if (attempt > 0) await sleep(2000 * attempt);
      const [txResp, ckResp] = await Promise.all([
        fetchWithTimeout(suiRpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sui_getTotalTransactionBlocks", params: [] }),
        }, 10_000),
        fetchWithTimeout(suiRpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "sui_getLatestCheckpointSequenceNumber", params: [] }),
        }, 10_000),
      ]);
      if (!txResp.ok || !ckResp.ok) throw new Error(`RPC HTTP error: ${txResp.status}`);
      const txJson = await txResp.json() as { result?: string };
      const ckJson = await ckResp.json() as { result?: string };
      const totalTx = BigInt(txJson.result ?? "0");
      const latestCk = BigInt(ckJson.result ?? "0");
      return { totalTxBlocks: totalTx, latestCheckpoint: latestCk };
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      console.error(`[showcase-agent] Sui RPC attempt ${attempt + 1} failed:`, lastErr.message);
    }
  }
  throw lastErr;
}

// ─── Anchor creation ──────────────────────────────────────────────────────────

async function createShowcaseAnchor(
  signer: Ed25519Keypair,
  packageId: string,
  network: "testnet" | "mainnet"
): Promise<{ anchorId: string; capId: string; digest: string }> {
  const suiClient = new SuiClient({ url: getFullnodeUrl(network) });
  const { Transaction } = await import("@mysten/sui/transactions");
  const tx = new Transaction();
  tx.moveCall({
    target: `${packageId}::trace::create`,
    arguments: [tx.pure.string("sui-market-watch"), tx.object(SUI_CLOCK)],
  });
  const result = await suiClient.signAndExecuteTransaction({
    signer,
    transaction: tx,
    options: { showEffects: true, showObjectChanges: true },
  });
  if (result.effects?.status?.status !== "success") {
    throw new Error(`[showcase-agent] create tx failed: ${JSON.stringify(result.effects?.status)}`);
  }
  let anchorId = "";
  let capId = "";
  for (const change of result.objectChanges ?? []) {
    if (change.type === "created") {
      const objType = change.objectType ?? "";
      if (objType.includes("::trace::TraceAnchor")) anchorId = change.objectId;
      else if (objType.includes("::trace::TraceCap")) capId = change.objectId;
    }
  }
  if (!anchorId || !capId) {
    throw new Error(`[showcase-agent] could not extract anchorId/capId from tx object changes`);
  }
  return { anchorId, capId, digest: result.digest };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  loadEnv();
  console.log("[showcase-agent] starting SUI market-watch agent...");

  const network = (process.env["SUI_NETWORK"] ?? "testnet") as "testnet" | "mainnet";
  const packageId = process.env["MEMTRACE_PACKAGE_ID"] ?? (() => {
    throw new Error("[showcase-agent] MEMTRACE_PACKAGE_ID not set in .env");
  })();

  const keystorePath = process.env["SUI_KEYSTORE_PATH"] ??
    join(process.env["HOME"] ?? os.homedir(), ".sui/sui_config/sui.keystore");
  const keyIndex = Number(process.env["SUI_KEY_INDEX"] ?? "1");
  const signer = loadSignerFromKeystore(keystorePath, keyIndex);
  console.log("[showcase-agent] signer:", signer.getPublicKey().toSuiAddress());

  // Resolve or create anchor
  let anchorId = process.env["SHOWCASE_ANCHOR_ID"] ?? "";
  let capId = process.env["SHOWCASE_CAP_ID"] ?? "";

  // Also check deployment.json
  if ((!anchorId || !capId) && existsSync(DEPLOYMENT_PATH)) {
    try {
      const dep = JSON.parse(readFileSync(DEPLOYMENT_PATH, "utf-8")) as {
        showcase?: { anchorId?: string; capId?: string };
      };
      anchorId = dep.showcase?.anchorId ?? anchorId;
      capId = dep.showcase?.capId ?? capId;
    } catch {
      // ignore parse errors, will create fresh
    }
  }

  if (!anchorId || !capId) {
    console.log("[showcase-agent] no existing showcase anchor; creating fresh anchor for sui-market-watch...");
    const created = await createShowcaseAnchor(signer, packageId, network);
    anchorId = created.anchorId;
    capId = created.capId;
    console.log(`[showcase-agent] new anchor: ${anchorId}`);
    console.log(`[showcase-agent] new cap:    ${capId}`);
    console.log(`[showcase-agent] create tx:  ${created.digest}`);

    // Record in deployment.json
    const dep = existsSync(DEPLOYMENT_PATH)
      ? JSON.parse(readFileSync(DEPLOYMENT_PATH, "utf-8"))
      : {};
    dep.showcase = {
      anchorId,
      capId,
      createDigest: created.digest,
      agentId: "sui-market-watch",
      createdAt: new Date().toISOString(),
      network,
    };
    writeFileSync(DEPLOYMENT_PATH, JSON.stringify(dep, null, 2) + "\n", "utf-8");
    console.log("[showcase-agent] deployment.json updated with showcase anchor.");

    // Wait for the new anchor to be indexed by the fullnode before opening the session
    console.log("[showcase-agent] waiting 8s for anchor to be indexed by testnet fullnode...");
    await sleep(8_000);
  } else {
    console.log(`[showcase-agent] using existing anchor: ${anchorId}`);
  }

  const suiRpcUrl = `https://fullnode.${network}.sui.io:443`;
  const suiClient = new SuiClient({ url: getFullnodeUrl(network) });

  // MemWal bridge: mirror every checkpoint into Walrus Memory on the LIVE path.
  // fromEnv() returns null unless MEMWAL_KEY + MEMWAL_ACCOUNT_ID are both set,
  // in which case the 24/7 anchor's checkpoints attempt the mirror (and log a
  // skip reason when the relayer is unreachable on this network). This is the
  // real bridge on the live feeder, not a CLI-only one-shot.
  const memWalBridge = MemWalBridge.fromEnv();
  console.log(
    `[showcase-agent] MemWal bridge ${memWalBridge ? "ACTIVE" : "inactive (MEMWAL_KEY/MEMWAL_ACCOUNT_ID not both set)"}`
  );

  // Open MemTrace session
  const trace = await MemTrace.open({
    suiNetwork: network,
    anchorId,
    capId,
    packageId,
    signer,
    walrus: {
      publisherUrl: process.env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space",
      aggregatorUrl: process.env["WALRUS_AGGREGATOR"] ?? "https://aggregator.walrus-testnet.walrus.space",
      epochs: Number(process.env["WALRUS_EPOCHS"] ?? "15"),
    },
    startSession: true,
    intervalMs: 300_000, // auto-checkpoint every 5 min
    spillPath: join(REPO_ROOT, ".showcase-spill.jsonl"),
    memWalBridge, // mirror checkpoints into Walrus Memory on the live path
  });

  console.log("[showcase-agent] session open; entering market-watch loop...");

  // Renewal-aware config: keep the on-chain head blob alive by republishing the
  // same bytes (same blobId/root, later end_epoch) before its Walrus TTL expires.
  // Every forward checkpoint already stores fresh bytes with `epochs` ahead, so the
  // head is normally fresh; this is the explicit safety net for an idle head.
  const renewCfg = {
    anchorCfg: {
      network,
      packageId,
      anchorId,
      capId,
      signer,
    },
    walrusCfg: {
      publisherUrl: process.env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space",
      aggregatorUrl: process.env["WALRUS_AGGREGATOR"] ?? "https://aggregator.walrus-testnet.walrus.space",
      epochs: Number(process.env["WALRUS_EPOCHS"] ?? "15"),
    },
    suiClient,
    thresholdEpochs: Number(process.env["WALRUS_RENEW_THRESHOLD"] ?? "3"),
  };
  // Check TTL roughly every 30 cycles (~30 min); cheap when not near expiry.
  const RENEW_EVERY_CYCLES = Number(process.env["WALRUS_RENEW_EVERY_CYCLES"] ?? "30");

  // Strategy state
  const stratState = emptyState();
  let lastStateCheckpoint = Date.now();
  const STATE_CHECKPOINT_INTERVAL = 300_000; // 5 min
  let cycleCount = 0;

  // Signal handler for graceful shutdown
  const shutdown = async (sig: string) => {
    console.log(`\n[showcase-agent] received ${sig}; flushing trace...`);
    const cp = await trace.flush();
    if (cp) {
      console.log(`[showcase-agent] final checkpoint: blobId=${cp.blobId} digest=${cp.digest}`);
    }
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT").catch(console.error));
  process.on("SIGTERM", () => shutdown("SIGTERM").catch(console.error));

  // Main loop
  while (true) {
    cycleCount++;
    console.log(`\n[showcase-agent] === cycle ${cycleCount} (${new Date().toISOString()}) ===`);

    // 1. Fetch SUI price from CoinGecko
    let priceData: PriceData | null = null;
    try {
      priceData = await fetchSuiPrice();
      const changeSign = priceData.change24h >= 0 ? "+" : "";
      const summary = `SUI at $${priceData.price.toFixed(4)}, ${changeSign}${priceData.change24h.toFixed(2)}% 24h`;
      trace.append({
        kind: "observation",
        body: {
          source: "coingecko",
          data: { price: priceData.price, change24h: priceData.change24h },
          summary,
        },
      });
      console.log(`[showcase-agent] obs: ${summary}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      trace.append({
        kind: "error",
        body: {
          message: `CoinGecko fetch failed: ${msg}`,
          scope: "coingecko",
          recoverable: true,
        },
      });
      console.error("[showcase-agent] price fetch error:", msg);
    }

    // 2. Fetch Sui network stats
    try {
      const stats = await fetchSuiNetworkStats(suiRpcUrl);
      trace.append({
        kind: "observation",
        body: {
          source: "sui-rpc",
          data: {
            totalTxBlocks: stats.totalTxBlocks.toString(),
            latestCheckpoint: stats.latestCheckpoint.toString(),
          },
          summary: `Sui testnet: checkpoint #${stats.latestCheckpoint.toLocaleString()}, total tx ${stats.totalTxBlocks.toLocaleString()}`,
        },
      });
      console.log(`[showcase-agent] sui stats: checkpoint=${stats.latestCheckpoint}, totalTx=${stats.totalTxBlocks}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      trace.append({
        kind: "error",
        body: {
          message: `Sui RPC fetch failed: ${msg}`,
          scope: "sui-rpc",
          recoverable: true,
        },
      });
      console.error("[showcase-agent] sui rpc error:", msg);
    }

    // 3. Run strategy if price data is available
    if (priceData !== null) {
      const decision = runStrategy(stratState, priceData.price, priceData.change24h);
      trace.append({
        kind: "decision",
        body: {
          action: decision.action,
          reason: decision.reason,
          confidence: Math.round(decision.confidence * 1000) / 1000,
          inputs: decision.inputs,
        },
      });
      console.log(`[showcase-agent] decision: action=${decision.action} conf=${decision.confidence.toFixed(3)}`);
      console.log(`[showcase-agent] reason: ${decision.reason}`);

      // 4. Emit action entry on threshold crossings
      if (decision.action !== "hold" && decision.action !== "widen_band") {
        const detail = decision.action === "alert_uptrend"
          ? `uptrend alert: SMA-5 ${decision.inputs.sma5.toFixed(4)} > SMA-20 ${decision.inputs.sma20.toFixed(4)} at price $${decision.inputs.price.toFixed(4)}`
          : `downtrend alert: SMA-5 ${decision.inputs.sma5.toFixed(4)} < SMA-20 ${decision.inputs.sma20.toFixed(4)} at price $${decision.inputs.price.toFixed(4)}`;
        trace.append({
          kind: "action",
          body: {
            action: "post_alert",
            target: "log",
            result: "ok",
            detail,
          },
        });
        console.log(`[showcase-agent] action logged: ${detail}`);
      } else if (decision.action === "widen_band") {
        trace.append({
          kind: "action",
          body: {
            action: "widen_band",
            target: "strategy",
            result: "ok",
            detail: `vol ${decision.inputs.vol24h.toFixed(2)}% > ${VOL_BAND_THRESHOLD}%; band widened for this cycle`,
          },
        });
      }
    }

    // 5. Periodic state snapshot every 5 min
    const now = Date.now();
    if (now - lastStateCheckpoint >= STATE_CHECKPOINT_INTERVAL) {
      trace.append({
        kind: "state",
        body: {
          rollingPrices: stratState.prices,
          lastSignal: stratState.lastSignal,
          lastSma5: stratState.lastSma5,
          lastSma20: stratState.lastSma20,
          lastCrossoverAt: stratState.lastCrossoverAt,
          cycleCount,
          snapshotAt: now,
        },
      });
      lastStateCheckpoint = now;
      console.log(`[showcase-agent] state snapshot saved (cycle ${cycleCount})`);
    }

    // 6. Periodic Walrus TTL renewal check: keep the on-chain head blob alive.
    if (cycleCount % RENEW_EVERY_CYCLES === 0) {
      try {
        const r = await renewIfNeeded(renewCfg);
        if (r.status === "renewed") {
          console.log(
            `[showcase-agent] BLOB TTL renewed: end_epoch ${r.endEpoch} -> ${r.newEndEpoch} (cur ${r.currentEpoch}) digest=${r.digest}`
          );
        } else {
          console.log(
            `[showcase-agent] BLOB TTL ${r.status}: end=${r.endEpoch} cur=${r.currentEpoch} ${r.reason ?? ""}`
          );
        }
      } catch (err) {
        console.error("[showcase-agent] TTL renewal check failed (non-fatal):", String(err));
      }
    }

    // Wait ~60s before next cycle (jittered slightly to avoid hitting rate limits in lockstep)
    const jitter = Math.floor(Math.random() * 10_000);
    await sleep(60_000 + jitter);
  }
}

main().catch((err) => {
  console.error("[showcase-agent] fatal error:", err);
  process.exit(1);
});
