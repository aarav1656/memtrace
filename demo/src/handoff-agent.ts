/**
 * demo/src/handoff-agent.ts
 *
 * Live dual-agent handoff demo agent.
 *
 * Runs as both "Agent A" (before the kill) and "Agent B" (the cold-start resume).
 * Mode is selected by the HANDOFF_AGENT_MODE env var:
 *   "A"  - start fresh session, append entries every ~2s, checkpoint on SHORT interval
 *   "B"  - cold start from public anchor ID only, resume state, continue same work loop
 *
 * Prints:
 *   [A] session=S seq=N <kind>  <body-summary>
 *   [B] resumed: N entries, session S, restored state {...}
 *   [B] session=S seq=N <kind>  <body-summary>
 *
 * Only ONE agent should run at a time (kill A fully before B starts).
 * Both write to TRACE_ANCHOR_ID from .env.
 */

import { MemTrace } from "@memtrace/core";
import { readFileSync, existsSync, writeFileSync } from "fs";
import { join } from "path";
import os from "os";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";

// ─── Colors ──────────────────────────────────────────────────────────────────

const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const BOLD = "\x1b[1m";
const RESET = "\x1b[0m";
const RED = "\x1b[31m";
const MAGENTA = "\x1b[35m";

function fmtNow(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 23);
}

// ─── Load .env (from cwd, used for both modes) ───────────────────────────────

function loadEnv(): void {
  const envPath = join(process.cwd(), ".env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    if (!(k in process.env)) process.env[k] = v;
  }
}

function loadSigner(): Ed25519Keypair {
  const keystorePath =
    process.env["SUI_KEYSTORE_PATH"] ??
    join(process.env["HOME"] ?? os.homedir(), ".sui/sui_config/sui.keystore");
  const keyIndex = Number(process.env["SUI_KEY_INDEX"] ?? "1");
  const keys: string[] = JSON.parse(readFileSync(keystorePath, "utf-8"));
  const keyBytes = Buffer.from(keys[keyIndex], "base64");
  return Ed25519Keypair.fromSecretKey(keyBytes.slice(1));
}

// ─── Entry templates (realistic agent decisions and observations) ─────────────

const DECISION_TEMPLATES = [
  { action: "select_source", rationale: "highest relevance score", confidence: 0.92 },
  { action: "parse_document", rationale: "structured data detected", confidence: 0.88 },
  { action: "filter_results", rationale: "noise threshold exceeded", confidence: 0.95 },
  { action: "summarize_chunk", rationale: "token budget constraint", confidence: 0.83 },
  { action: "rerank_candidates", rationale: "semantic similarity reordering", confidence: 0.91 },
  { action: "cache_intermediate", rationale: "repeated sub-query pattern", confidence: 0.87 },
  { action: "expand_query", rationale: "insufficient initial results", confidence: 0.79 },
  { action: "validate_output", rationale: "format compliance check", confidence: 0.96 },
];

const OBSERVATION_TEMPLATES = [
  { source: "web_index", hits: 42, latency_ms: 210 },
  { source: "vector_store", hits: 17, latency_ms: 45 },
  { source: "rss_feed", hits: 8, latency_ms: 320 },
  { source: "database", hits: 103, latency_ms: 85 },
  { source: "api_endpoint", status: 200, latency_ms: 430 },
  { source: "cache_hit", hits: 1, latency_ms: 3 },
];

function pickDecision(seq: number): Record<string, unknown> {
  return DECISION_TEMPLATES[seq % DECISION_TEMPLATES.length];
}

function pickObservation(seq: number): Record<string, unknown> {
  return OBSERVATION_TEMPLATES[seq % OBSERVATION_TEMPLATES.length];
}

// ─── Status file (agent A writes seq periodically so B can compare) ──────────

const STATUS_FILE = process.env["HANDOFF_STATUS_FILE"] ?? "";

function writeStatus(seq: number, session: string): void {
  if (!STATUS_FILE) return;
  try {
    writeFileSync(STATUS_FILE, JSON.stringify({ seq, session, ts: Date.now() }), "utf-8");
  } catch {
    // non-fatal
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  loadEnv();

  const mode = (process.env["HANDOFF_AGENT_MODE"] ?? "A").toUpperCase();
  const anchorId =
    process.env["TRACE_ANCHOR_ID"] ??
    (() => {
      throw new Error("[handoff-agent] TRACE_ANCHOR_ID not set");
    })();
  const capId =
    process.env["TRACE_CAP_ID"] ??
    (() => {
      throw new Error("[handoff-agent] TRACE_CAP_ID not set");
    })();
  const packageId =
    process.env["MEMTRACE_PACKAGE_ID"] ??
    (() => {
      throw new Error("[handoff-agent] MEMTRACE_PACKAGE_ID not set");
    })();
  const network = (process.env["SUI_NETWORK"] ?? "testnet") as "testnet" | "mainnet";
  const publisherUrl =
    process.env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space";
  const aggregatorUrl =
    process.env["WALRUS_AGGREGATOR"] ?? "https://aggregator.walrus-testnet.walrus.space";
  const epochs = Number(process.env["WALRUS_EPOCHS"] ?? "15");

  // Checkpoint interval: short for demo (45s default, overridable)
  const intervalMs = Number(process.env["HANDOFF_CHECKPOINT_INTERVAL_MS"] ?? "45000");
  // Entry append interval: 2s default
  const appendIntervalMs = Number(process.env["HANDOFF_APPEND_INTERVAL_MS"] ?? "2000");

  if (mode === "A") {
    // ── Agent A: fresh session, append entries, checkpoint on interval ─────────
    const signer = loadSigner();

    console.log(
      `${BOLD}${CYAN}[A] ${fmtNow()} starting session on anchor ${anchorId.slice(0, 16)}...${RESET}`
    );

    const trace = await MemTrace.open({
      suiNetwork: network,
      anchorId,
      capId,
      packageId,
      signer,
      walrus: { publisherUrl, aggregatorUrl, epochs },
      startSession: true,
      intervalMs,
    });

    const anchorState = await trace.anchorState();
    const session = `s-${anchorState.sessionCount}`;
    let seq = anchorState.entryCount;

    console.log(
      `${BOLD}${CYAN}[A] ${fmtNow()} session=${YELLOW}${session}${RESET} initialSeq=${seq} checkpointInterval=${intervalMs / 1000}s${RESET}`
    );
    console.log(`${CYAN}[A] ${fmtNow()} appending entries every ${appendIntervalMs / 1000}s...${RESET}`);

    // Write initial state entry
    const stateEntry = trace.append({
      kind: "state",
      body: { task: "research_pipeline", status: "running", startedAt: Date.now() },
    });
    console.log(
      `${GREEN}[A] ${fmtNow()} seq=${BOLD}${stateEntry.seq}${RESET}${GREEN} state  task=research_pipeline status=running${RESET}`
    );
    seq++;

    writeStatus(seq, session);

    // Work loop: alternate decisions and observations
    let running = true;
    process.on("SIGTERM", () => { running = false; });

    let loopSeq = seq;

    const doWork = (): void => {
      if (!running) return;

      // Alternate between decision and observation
      const kind = loopSeq % 2 === 0 ? "decision" : "observation";
      const body =
        kind === "decision"
          ? { ...pickDecision(loopSeq), seq_hint: loopSeq }
          : { ...pickObservation(loopSeq), seq_hint: loopSeq };

      const entry = trace.append({ kind, body });
      const color = kind === "decision" ? YELLOW : CYAN;
      const summary =
        kind === "decision"
          ? `action=${(body as Record<string, unknown>)["action"]} conf=${(body as Record<string, unknown>)["confidence"]}`
          : `source=${(body as Record<string, unknown>)["source"]} hits=${(body as Record<string, unknown>)["hits"]}`;

      console.log(
        `${color}[A] ${fmtNow()} session=${session} seq=${BOLD}${entry.seq}${RESET}${color}  ${kind.padEnd(11)}  ${summary}${RESET}`
      );

      loopSeq++;
      writeStatus(loopSeq, session);

      // Schedule next iteration
      if (running) {
        setTimeout(doWork, appendIntervalMs);
      }
    };

    // Start loop after a brief delay so first state entry is clearly visible
    setTimeout(doWork, appendIntervalMs);

    // Keep process alive
    await new Promise<void>((resolve) => {
      const keepAlive = setInterval(() => {
        if (!running) {
          clearInterval(keepAlive);
          resolve();
        }
      }, 500);
    });

  } else if (mode === "B") {
    // ── Agent B: cold start, resume from anchor, continue work loop ───────────
    // Only .env is available (signer for checkpoints). No state from machine A.
    const signer = loadSigner();

    console.log(
      `${BOLD}${MAGENTA}[B] ${fmtNow()} cold start on CLEAN machine${RESET}`
    );
    console.log(
      `${MAGENTA}[B] ${fmtNow()} anchor=${anchorId.slice(0, 16)}... (public ID only)${RESET}`
    );

    // Step 1: Resume from public anchor data
    const t0 = Date.now();
    const resumed = await MemTrace.resume({
      suiNetwork: network,
      anchorId,
      walrus: { aggregatorUrl, publisherUrl, epochs },
    });

    const elapsed = Date.now() - t0;

    console.log(
      `${BOLD}${GREEN}[B] ${fmtNow()} resumed: ${resumed.entryCount} entries, session ${resumed.sessionCount}, restored state ${JSON.stringify(resumed.state)} (${elapsed}ms)${RESET}`
    );

    // Verify the restored chain
    resumed.verify();
    console.log(
      `${GREEN}[B] ${fmtNow()} chain verified OK  rootHash=${resumed.rootHash.slice(0, 16)}...${RESET}`
    );

    // Step 2: Open a new writing session continuing from checkpoint
    const trace = await MemTrace.open({
      suiNetwork: network,
      anchorId,
      capId,
      packageId,
      signer,
      walrus: { publisherUrl, aggregatorUrl, epochs },
      startSession: true,
      intervalMs,
      initialSeq: resumed.entryCount,
      lastAnchoredHash: resumed.rootHash,
    });

    const anchorState = await trace.anchorState();
    const session = `s-${anchorState.sessionCount}`;
    let loopSeq = resumed.entryCount;

    console.log(
      `${MAGENTA}[B] ${fmtNow()} continuing as session=${BOLD}${session}${RESET}${MAGENTA} from seq=${loopSeq}${RESET}`
    );

    // Write handoff state entry
    const handoffEntry = trace.append({
      kind: "handoff",
      body: {
        from_session: `s-${resumed.sessionCount}`,
        to_session: session,
        resumed_at: Date.now(),
        prior_entries: resumed.entryCount,
        machine: "B-coldstart",
      },
    });
    console.log(
      `${MAGENTA}[B] ${fmtNow()} session=${session} seq=${BOLD}${handoffEntry.seq}${RESET}${MAGENTA}  handoff     prior_entries=${resumed.entryCount}${RESET}`
    );
    loopSeq++;

    // Continue work loop
    let running = true;
    process.on("SIGTERM", () => { running = false; });

    const doWork = (): void => {
      if (!running) return;

      const kind = loopSeq % 2 === 0 ? "decision" : "observation";
      const body =
        kind === "decision"
          ? { ...pickDecision(loopSeq), seq_hint: loopSeq, machine: "B" }
          : { ...pickObservation(loopSeq), seq_hint: loopSeq, machine: "B" };

      const entry = trace.append({ kind, body });
      const color = kind === "decision" ? YELLOW : MAGENTA;
      const summary =
        kind === "decision"
          ? `action=${(body as Record<string, unknown>)["action"]} conf=${(body as Record<string, unknown>)["confidence"]}`
          : `source=${(body as Record<string, unknown>)["source"]} hits=${(body as Record<string, unknown>)["hits"]}`;

      console.log(
        `${color}[B] ${fmtNow()} session=${session} seq=${BOLD}${entry.seq}${RESET}${color}  ${kind.padEnd(11)}  ${summary}${RESET}`
      );

      loopSeq++;
      writeStatus(loopSeq, session);

      if (running) {
        setTimeout(doWork, appendIntervalMs);
      }
    };

    setTimeout(doWork, appendIntervalMs);

    // Keep alive until told to stop or max entries reached
    const maxBEntries = Number(process.env["HANDOFF_B_MAX_ENTRIES"] ?? "20");

    await new Promise<void>((resolve) => {
      const keepAlive = setInterval(() => {
        if (!running || loopSeq - resumed.entryCount >= maxBEntries + 1) {
          clearInterval(keepAlive);
          running = false;
          resolve();
        }
      }, 500);
    });

    // Final checkpoint
    console.log(`${BOLD}${GREEN}[B] ${fmtNow()} final checkpoint...${RESET}`);
    const cp = await trace.flush();
    if (cp) {
      console.log(`${GREEN}[B] ${fmtNow()} checkpoint done: blob=${cp.blobId.slice(0, 20)}... digest=${cp.digest.slice(0, 16)}...${RESET}`);
    } else {
      console.log(`${GREEN}[B] ${fmtNow()} nothing to checkpoint (buffer empty)${RESET}`);
    }

    console.log(`${BOLD}${GREEN}[B] ${fmtNow()} done. Appended ${loopSeq - resumed.entryCount} new entries after handoff.${RESET}`);

  } else {
    console.error(`[handoff-agent] unknown mode: ${mode}. Set HANDOFF_AGENT_MODE=A or B`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("[handoff-agent] fatal:", err);
  process.exit(1);
});
