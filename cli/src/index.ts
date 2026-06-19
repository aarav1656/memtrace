#!/usr/bin/env node
/**
 * memtrace CLI - Phase 4 (PRD 4.4)
 *
 * Commands: init, log, show, verify, resume, replay, checkpoint
 * --json flag on every command for machine-readable output.
 *
 * Thin layer over @memtrace/core. No logic duplication.
 */

import { Command } from "commander";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";
import { pathToFileURL } from "url";
import { createInterface } from "readline";
import {
  readAnchor,
  submitCheckpoint,
  walrusPublish,
  walrusFetch,
  walrusFetchText,
  resumeTrace,
  verifyChain,
  buildEntry,
  canonicalJson,
  queryCheckpointEvents,
  queryAllCheckpointEvents,
  buildLineageGraph,
  renderLineageAscii,
  GENESIS_PREV,
  makeSuiClient,
  registerAnchor,
  queryRegisteredEvents,
  blake2b256HexFromBytes,
  createSealClient,
  sealEncryptSegment,
  serializeEncryptedSegment,
  parseEncryptedSegmentBlob,
  MemWalBridge,
  recallFromChain,
  loadEmbedConfig,
} from "@memtrace/core";
import type { TraceEntry, EntryKind, WalrusConfig, SealConfig } from "@memtrace/core";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";

// ──────────────────────────────────────────────────────────────────────────────
// Config file: .memtrace.json (written by init, read by all other commands)
// ──────────────────────────────────────────────────────────────────────────────

interface MemtraceConfig {
  network: "testnet" | "mainnet";
  packageId: string;
  anchorId: string;
  capId: string;
  publisherUrl: string;
  aggregatorUrl: string;
  epochs: number;
  agentId: string;
}

const CONFIG_FILE = ".memtrace.json";

function readConfig(configPath?: string): MemtraceConfig {
  const p = configPath ?? join(process.cwd(), CONFIG_FILE);
  if (!existsSync(p)) {
    // Fall back to env vars (for scripted use without init)
    return loadConfigFromEnv();
  }
  try {
    return JSON.parse(readFileSync(p, "utf-8")) as MemtraceConfig;
  } catch (err) {
    throw new Error(`[cli] failed to read ${p}: ${err}`);
  }
}

/** Load key=value pairs from a .env file into process.env (no-op if file absent). */
export function loadEnvFile(dir?: string): void {
  const envPath = join(dir ?? process.cwd(), ".env");
  if (!existsSync(envPath)) return;
  const envContent = readFileSync(envPath, "utf-8");
  for (const line of envContent.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}

function loadConfigFromEnv(): MemtraceConfig {
  loadEnvFile();

  const required = (k: string): string => {
    const v = process.env[k];
    if (!v) throw new Error(`[cli] missing env var: ${k} (run memtrace init or set env vars)`);
    return v;
  };

  return {
    network: (process.env["SUI_NETWORK"] ?? "testnet") as "testnet" | "mainnet",
    packageId: required("MEMTRACE_PACKAGE_ID"),
    anchorId: required("TRACE_ANCHOR_ID"),
    capId: required("TRACE_CAP_ID"),
    publisherUrl: process.env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space",
    aggregatorUrl: process.env["WALRUS_AGGREGATOR"] ?? "https://aggregator.walrus-testnet.walrus.space",
    epochs: Number(process.env["WALRUS_EPOCHS"] ?? "15"),
    agentId: process.env["AGENT_ID"] ?? "unknown",
  };
}

/**
 * Read-only config for commands that only inspect the chain (log, show, verify, resume, replay).
 * Requirements:
 *   - packageId: from --package flag (highest priority), then MEMTRACE_PACKAGE_ID env, then config file
 *   - anchorId: from --anchor flag (highest priority), then TRACE_ANCHOR_ID env, then config file
 *   - capId / signer: NOT required
 *
 * Allows a clean outsider (Persona C per PRD) to run with only:
 *   node memtrace/cli/dist/index.js verify --anchor <id> --package <pkg>
 */
export function readConfigReadOnly(opts: {
  configPath?: string;
  anchorFlag?: string;
  packageFlag?: string;
}): { packageId: string; anchorId: string; network: "testnet" | "mainnet"; publisherUrl: string; aggregatorUrl: string; epochs: number } {
  // Always attempt to load .env so env vars are populated
  loadEnvFile();

  // Attempt to read config file (optional)
  let fileConfig: MemtraceConfig | null = null;
  const p = opts.configPath ?? join(process.cwd(), CONFIG_FILE);
  if (existsSync(p)) {
    try {
      fileConfig = JSON.parse(readFileSync(p, "utf-8")) as MemtraceConfig;
    } catch (err) {
      // Read-only mode can proceed on flags/env, but say so out loud.
      console.error(`[cli] ignoring malformed config file ${p}:`, err);
    }
  }

  // packageId resolution: flag > env > config file > error
  const packageId =
    opts.packageFlag ??
    process.env["MEMTRACE_PACKAGE_ID"] ??
    fileConfig?.packageId;
  if (!packageId) {
    throw new Error(
      "[cli] package ID required: pass --package <id> or set MEMTRACE_PACKAGE_ID"
    );
  }

  // anchorId resolution: flag > env > config file > error
  const anchorId =
    opts.anchorFlag ??
    process.env["TRACE_ANCHOR_ID"] ??
    fileConfig?.anchorId;
  if (!anchorId) {
    throw new Error(
      "[cli] anchor ID required: pass --anchor <id> or set TRACE_ANCHOR_ID"
    );
  }

  return {
    packageId,
    anchorId,
    network: ((fileConfig?.network ?? process.env["SUI_NETWORK"] ?? "testnet") as "testnet" | "mainnet"),
    publisherUrl: fileConfig?.publisherUrl ?? process.env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space",
    aggregatorUrl: fileConfig?.aggregatorUrl ?? process.env["WALRUS_AGGREGATOR"] ?? "https://aggregator.walrus-testnet.walrus.space",
    epochs: fileConfig?.epochs ?? Number(process.env["WALRUS_EPOCHS"] ?? "15"),
  };
}

function loadSigner(): Ed25519Keypair {
  loadEnvFile();

  const keystorePath =
    process.env["SUI_KEYSTORE_PATH"] ??
    join(process.env["HOME"] ?? "/root", ".sui/sui_config/sui.keystore");

  const keyIndex = Number(process.env["SUI_KEY_INDEX"] ?? "1");

  const raw = readFileSync(keystorePath, "utf-8");
  const keys: string[] = JSON.parse(raw);
  if (keys.length === 0) throw new Error("[cli] keystore is empty");
  const key = keys[keyIndex];
  const keyBytes = Buffer.from(key, "base64");
  const privBytes = keyBytes.slice(1); // skip flag byte
  return Ed25519Keypair.fromSecretKey(privBytes);
}

// ──────────────────────────────────────────────────────────────────────────────
// Output helpers
// ──────────────────────────────────────────────────────────────────────────────

function jsonOut(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

function fmtTs(ms: number): string {
  return new Date(ms).toISOString();
}

function kindColor(kind: string): string {
  // ANSI colors for terminal; no colors in --json mode
  const map: Record<string, string> = {
    decision: "\x1b[34m",   // blue
    action: "\x1b[32m",     // green
    error: "\x1b[31m",      // red
    handoff: "\x1b[35m",    // purple
    observation: "\x1b[36m", // cyan
    state: "\x1b[33m",      // yellow
  };
  return map[kind] ?? "";
}

const RESET = "\x1b[0m";

function parseJsonl(text: string): TraceEntry[] {
  return text
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as TraceEntry);
}

// ──────────────────────────────────────────────────────────────────────────────
// CLI definition
// ──────────────────────────────────────────────────────────────────────────────

const program = new Command();

program
  .name("memtrace")
  .description("Inspect, verify, and replay MemTrace agent memory logs")
  .version("0.1.0")
  .option("--json", "Output as JSON (machine-readable)")
  .option("--config <path>", "Path to .memtrace.json (default: ./.memtrace.json)")
  .option("--anchor <id>", "Override anchor object ID")
  .option("--package <id>", "Deployed memtrace package ID (overrides MEMTRACE_PACKAGE_ID env)");

// ──────────────────────────────────────────────────────────────────────────────
// init
// ──────────────────────────────────────────────────────────────────────────────

program
  .command("init")
  .description("Create a new TraceAnchor on-chain and write .memtrace.json")
  .requiredOption("--agent-id <name>", "Human-readable agent label (e.g. leash-1)")
  .option("--network <net>", "Sui network: testnet or mainnet", "testnet")
  .option("--package-id <id>", "Deployed memtrace package ID (default: from env MEMTRACE_PACKAGE_ID)")
  .action(async (opts) => {
    const jsonMode = Boolean(program.opts().json);
    try {
      loadEnvFile();

      const network = opts.network as "testnet" | "mainnet";
      const packageId =
        opts.packageId ??
        process.env["MEMTRACE_PACKAGE_ID"] ??
        (() => { throw new Error("[cli] --package-id or MEMTRACE_PACKAGE_ID required"); })();

      const publisherUrl = process.env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space";
      const aggregatorUrl = process.env["WALRUS_AGGREGATOR"] ?? "https://aggregator.walrus-testnet.walrus.space";
      const epochs = Number(process.env["WALRUS_EPOCHS"] ?? "15");

      const signer = loadSigner();
      const suiClient = makeSuiClient(network);
      const address = signer.getPublicKey().toSuiAddress();

      if (!jsonMode) {
        console.log(`[init] creating anchor for agent "${opts.agentId}" on ${network}`);
        console.log(`[init] sender address: ${address}`);
      }

      // Build create transaction
      const { Transaction } = await import("@mysten/sui/transactions");
      // trace::create(agent_id: String, clock: &Clock, ctx) - clock is 0x6
      const SUI_CLOCK = "0x6";
      const tx = new Transaction();
      tx.moveCall({
        target: `${packageId}::trace::create`,
        arguments: [tx.pure.string(opts.agentId), tx.object(SUI_CLOCK)],
      });

      const result = await suiClient.signAndExecuteTransaction({
        signer,
        transaction: tx,
        options: { showEffects: true, showObjectChanges: true },
      });

      if (result.effects?.status?.status !== "success") {
        throw new Error(
          `[cli] create tx failed: ${JSON.stringify(result.effects?.status)}`
        );
      }

      // Extract anchor and cap IDs from object changes
      let anchorId = "";
      let capId = "";

      for (const change of result.objectChanges ?? []) {
        if (change.type === "created") {
          const objType = change.objectType ?? "";
          if (objType.includes("::trace::TraceAnchor")) {
            anchorId = change.objectId;
          } else if (objType.includes("::trace::TraceCap")) {
            capId = change.objectId;
          }
        }
      }

      if (!anchorId || !capId) {
        throw new Error(
          `[cli] could not find anchor/cap in tx object changes: ${JSON.stringify(result.objectChanges)}`
        );
      }

      const config: MemtraceConfig = {
        network,
        packageId,
        anchorId,
        capId,
        publisherUrl,
        aggregatorUrl,
        epochs,
        agentId: opts.agentId,
      };

      const configPath = program.opts().config ?? CONFIG_FILE;
      writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf-8");

      const output = {
        anchorId,
        capId,
        digest: result.digest,
        agentId: opts.agentId,
        network,
        configFile: configPath,
      };

      if (jsonMode) {
        jsonOut(output);
      } else {
        console.log(`[init] anchor: ${anchorId}`);
        console.log(`[init] cap:    ${capId}`);
        console.log(`[init] tx digest: ${result.digest}`);
        console.log(`[init] wrote ${configPath}`);
      }
    } catch (err) {
      console.error("[init] failed:", err);
      process.exit(1);
    }
  });

// ──────────────────────────────────────────────────────────────────────────────
// log
// ──────────────────────────────────────────────────────────────────────────────

program
  .command("log")
  .description("Show all entries in the latest segment (git-log style)")
  .option("-n <count>", "Show last N entries (default: all)", "")
  .action(async (opts) => {
    const globalOpts = program.opts();
    const jsonMode = Boolean(globalOpts.json);
    try {
      const cfg = readConfigReadOnly({
        configPath: globalOpts.config,
        anchorFlag: globalOpts.anchor,
        packageFlag: globalOpts.package,
      });
      const { anchorId } = cfg;
      const suiClient = makeSuiClient(cfg.network);
      const walrusCfg: WalrusConfig = {
        publisherUrl: cfg.publisherUrl,
        aggregatorUrl: cfg.aggregatorUrl,
        epochs: cfg.epochs,
      };

      const anchor = await readAnchor(suiClient, anchorId);

      if (!anchor.latestBlobId || anchor.latestBlobId === "") {
        if (jsonMode) {
          jsonOut({ entries: [], entryCount: 0, blobId: "" });
        } else {
          console.log("(no checkpoints yet)");
        }
        return;
      }

      const jsonlText = await walrusFetchText(walrusCfg, anchor.latestBlobId);
      let entries = parseJsonl(jsonlText);

      // Apply -n limit
      if (opts.n) {
        const n = Number(opts.n);
        if (n > 0) entries = entries.slice(-n);
      }

      if (jsonMode) {
        jsonOut({
          anchorId,
          agentId: anchor.agentId,
          entryCount: anchor.entryCount,
          sessionCount: anchor.sessionCount,
          blobId: anchor.latestBlobId,
          entries,
        });
        return;
      }

      // Terminal output: one line per entry
      console.log(
        `anchor: ${anchorId}  agent: ${anchor.agentId}  entries: ${anchor.entryCount}  sessions: ${anchor.sessionCount}`
      );
      console.log(`blob:   ${anchor.latestBlobId}`);
      console.log("");

      for (const e of entries) {
        const color = kindColor(e.kind);
        const bodySnippet = summarizeBody(e.body);
        console.log(
          `${String(e.seq).padStart(6, " ")}  ${fmtTs(e.ts)}  ${color}${e.kind.padEnd(11)}${RESET}  ${e.session}  ${bodySnippet}`
        );
      }
    } catch (err) {
      console.error("[log] failed:", err);
      process.exit(1);
    }
  });

function summarizeBody(body: Record<string, unknown>): string {
  const keys = Object.keys(body);
  if (keys.length === 0) return "{}";
  const first = keys[0];
  const val = body[first];
  const snippet = typeof val === "string" ? val.slice(0, 60) : JSON.stringify(val).slice(0, 60);
  return keys.length === 1 ? `${first}=${snippet}` : `${first}=${snippet} (+${keys.length - 1})`;
}

// ──────────────────────────────────────────────────────────────────────────────
// show <seq>
// ──────────────────────────────────────────────────────────────────────────────

program
  .command("show <seq>")
  .description("Show full details of entry at <seq>: body, hash, prev")
  .action(async (seqStr: string) => {
    const globalOpts = program.opts();
    const jsonMode = Boolean(globalOpts.json);
    const seq = Number(seqStr);
    if (!Number.isInteger(seq) || seq < 0) {
      console.error("[show] seq must be a non-negative integer");
      process.exit(1);
    }

    try {
      const cfg = readConfigReadOnly({
        configPath: globalOpts.config,
        anchorFlag: globalOpts.anchor,
        packageFlag: globalOpts.package,
      });
      const { anchorId } = cfg;
      const suiClient = makeSuiClient(cfg.network);
      const walrusCfg: WalrusConfig = {
        publisherUrl: cfg.publisherUrl,
        aggregatorUrl: cfg.aggregatorUrl,
        epochs: cfg.epochs,
      };

      const anchor = await readAnchor(suiClient, anchorId);

      if (!anchor.latestBlobId || anchor.latestBlobId === "") {
        throw new Error("no checkpoints found for this anchor");
      }

      const jsonlText = await walrusFetchText(walrusCfg, anchor.latestBlobId);
      const entries = parseJsonl(jsonlText);

      const entry = entries.find((e) => e.seq === seq);
      if (!entry) {
        throw new Error(
          `seq ${seq} not found in latest segment (seqs ${entries[0]?.seq}..${entries[entries.length - 1]?.seq})`
        );
      }

      if (jsonMode) {
        jsonOut(entry);
        return;
      }

      // Pretty-print
      const color = kindColor(entry.kind);
      console.log(`seq:     ${entry.seq}`);
      console.log(`ts:      ${fmtTs(entry.ts)} (${entry.ts})`);
      console.log(`session: ${entry.session}`);
      console.log(`kind:    ${color}${entry.kind}${RESET}`);
      console.log(`hash:    ${entry.hash}`);
      console.log(`prev:    ${entry.prev}`);
      console.log(`body:`);
      console.log(JSON.stringify(entry.body, null, 2).split("\n").map((l) => `  ${l}`).join("\n"));
    } catch (err) {
      console.error("[show] failed:", err);
      process.exit(1);
    }
  });

// ──────────────────────────────────────────────────────────────────────────────
// verify
// ──────────────────────────────────────────────────────────────────────────────

program
  .command("verify")
  .description("Fetch all segments, recompute hash chain, compare root vs anchor; exit 0 on pass, 1 on fail")
  .action(async () => {
    const globalOpts = program.opts();
    const jsonMode = Boolean(globalOpts.json);
    try {
      const cfg = readConfigReadOnly({
        configPath: globalOpts.config,
        anchorFlag: globalOpts.anchor,
        packageFlag: globalOpts.package,
      });
      const { anchorId } = cfg;
      const suiClient = makeSuiClient(cfg.network);
      const walrusCfg: WalrusConfig = {
        publisherUrl: cfg.publisherUrl,
        aggregatorUrl: cfg.aggregatorUrl,
        epochs: cfg.epochs,
      };

      const anchor = await readAnchor(suiClient, anchorId);

      if (!anchor.latestBlobId || anchor.latestBlobId === "") {
        const result = { ok: true, reason: "no checkpoints yet", entryCount: 0, anchorId };
        if (jsonMode) {
          jsonOut(result);
        } else {
          console.log("ok: no checkpoints yet");
        }
        return;
      }

      if (!jsonMode) {
        console.log(`verifying anchor ${anchorId}`);
        console.log(`fetching blob ${anchor.latestBlobId} from Walrus...`);
      }

      const jsonlText = await walrusFetchText(walrusCfg, anchor.latestBlobId);

      // Seal path: an encrypted segment is verified over its CIPHERTEXT bytes.
      // The on-chain root_hash is blake2b-256 of the serialized ciphertext blob,
      // so we recompute that hash and compare WITHOUT decrypting. This proves the
      // anchor commits to exactly the stored ciphertext (integrity without
      // disclosure) - no operator cooperation and no decryption key required.
      const encryptedSeg = parseEncryptedSegmentBlob(jsonlText);
      if (encryptedSeg) {
        const computedRoot = blake2b256HexFromBytes(
          new TextEncoder().encode(jsonlText)
        );
        const onChainRoot = anchor.rootHash;
        const ok = computedRoot === onChainRoot;
        const out = {
          ok,
          encrypted: true,
          decrypted: false,
          ciphertextBytes: encryptedSeg.ciphertext.length,
          sealPackageId: encryptedSeg.meta.sealPackageId,
          policyObjectId: encryptedSeg.meta.policyObjectId,
          rootHash: computedRoot,
          onChainRoot,
          anchorEntryCount: anchor.entryCount,
          blobId: anchor.latestBlobId,
          anchorId,
          ...(ok ? {} : { reason: `ciphertext root mismatch: on-chain=${onChainRoot}, computed=${computedRoot}` }),
        };
        if (jsonMode) {
          jsonOut(out);
        } else if (ok) {
          console.log(`\x1b[32mOK\x1b[0m  Seal-encrypted segment verified over ciphertext (NOT decrypted)`);
          console.log(`ciphertext: ${encryptedSeg.ciphertext.length} bytes`);
          console.log(`root:  ${computedRoot}`);
          console.log(`blob:  ${anchor.latestBlobId}`);
        } else {
          console.error(`\x1b[31mFAIL\x1b[0m ciphertext root mismatch`);
          console.error(`  on-chain: ${onChainRoot}`);
          console.error(`  computed: ${computedRoot}`);
        }
        if (!ok) process.exit(1);
        return;
      }

      const entries = parseJsonl(jsonlText);

      if (!jsonMode) {
        console.log(`loaded ${entries.length} entries, recomputing hash chain...`);
      }

      const chainResult = verifyChain(entries);
      if (!chainResult.ok) {
        const out = {
          ok: false,
          badSeq: chainResult.badSeq,
          reason: chainResult.reason,
          anchorId,
          blobId: anchor.latestBlobId,
        };
        if (jsonMode) {
          jsonOut(out);
        } else {
          console.error(`\x1b[31mFAIL\x1b[0m chain broken at seq ${chainResult.badSeq}: ${chainResult.reason}`);
        }
        process.exit(1);
      }

      // Compare root vs on-chain
      const computedRoot = entries[entries.length - 1].hash;
      const onChainRoot = anchor.rootHash;

      if (computedRoot !== onChainRoot) {
        const out = {
          ok: false,
          reason: `root hash mismatch: on-chain=${onChainRoot}, computed=${computedRoot}`,
          badSeq: entries[entries.length - 1].seq,
          anchorId,
          blobId: anchor.latestBlobId,
        };
        if (jsonMode) {
          jsonOut(out);
        } else {
          console.error(
            `\x1b[31mFAIL\x1b[0m root hash mismatch at seq ${entries[entries.length - 1].seq}`
          );
          console.error(`  on-chain: ${onChainRoot}`);
          console.error(`  computed: ${computedRoot}`);
        }
        process.exit(1);
      }

      const out = {
        ok: true,
        entryCount: entries.length,
        anchorEntryCount: anchor.entryCount,
        rootHash: computedRoot,
        blobId: anchor.latestBlobId,
        anchorId,
      };

      if (jsonMode) {
        jsonOut(out);
      } else {
        console.log(`\x1b[32mOK\x1b[0m  ${entries.length} entries verified`);
        console.log(`root:  ${computedRoot}`);
        console.log(`blob:  ${anchor.latestBlobId}`);
      }
    } catch (err) {
      const msg = String(err);
      if (program.opts().json) {
        jsonOut({ ok: false, reason: msg });
      } else {
        console.error("[verify] failed:", err);
      }
      process.exit(1);
    }
  });

// ──────────────────────────────────────────────────────────────────────────────
// resume
// ──────────────────────────────────────────────────────────────────────────────

program
  .command("resume")
  .description("Print the latest checkpoint state JSON (for shell-scripted agents)")
  .action(async () => {
    const globalOpts = program.opts();
    const jsonMode = Boolean(globalOpts.json);
    try {
      const cfg = readConfigReadOnly({
        configPath: globalOpts.config,
        anchorFlag: globalOpts.anchor,
        packageFlag: globalOpts.package,
      });
      const { anchorId } = cfg;
      const suiClient = makeSuiClient(cfg.network);
      const walrusCfg: WalrusConfig = {
        publisherUrl: cfg.publisherUrl,
        aggregatorUrl: cfg.aggregatorUrl,
        epochs: cfg.epochs,
      };

      const result = await resumeTrace(suiClient, walrusCfg, anchorId);

      const out = {
        anchorId,
        entryCount: result.entryCount,
        sessionCount: result.sessionCount,
        rootHash: result.rootHash,
        blobId: result.blobId,
        state: result.state,
        tail5: result.tail(5),
      };

      if (jsonMode) {
        jsonOut(out);
      } else {
        console.log(`anchor:   ${anchorId}`);
        console.log(`entries:  ${result.entryCount}`);
        console.log(`sessions: ${result.sessionCount}`);
        console.log(`blob:     ${result.blobId}`);
        console.log(`root:     ${result.rootHash}`);
        console.log("");
        if (result.state) {
          console.log("state:");
          console.log(JSON.stringify(result.state, null, 2).split("\n").map((l) => `  ${l}`).join("\n"));
        } else {
          console.log("state: (none)");
        }
        const tail = result.tail(5);
        if (tail.length > 0) {
          console.log("\nlast 5 entries:");
          for (const e of tail) {
            const color = kindColor(e.kind);
            console.log(`  ${e.seq}  ${fmtTs(e.ts)}  ${color}${e.kind}${RESET}  ${summarizeBody(e.body)}`);
          }
        }
      }
    } catch (err) {
      console.error("[resume] failed:", err);
      process.exit(1);
    }
  });

// ──────────────────────────────────────────────────────────────────────────────
// replay [--speed <Nx>]
// ──────────────────────────────────────────────────────────────────────────────

program
  .command("replay")
  .description("Terminal playback of the trace timeline")
  .option("--speed <factor>", "Playback speed multiplier, e.g. 10x means 10x faster", "1x")
  .action(async (opts) => {
    const globalOpts = program.opts();
    const jsonMode = Boolean(globalOpts.json);
    try {
      const cfg = readConfigReadOnly({
        configPath: globalOpts.config,
        anchorFlag: globalOpts.anchor,
        packageFlag: globalOpts.package,
      });
      const { anchorId } = cfg;
      const suiClient = makeSuiClient(cfg.network);
      const walrusCfg: WalrusConfig = {
        publisherUrl: cfg.publisherUrl,
        aggregatorUrl: cfg.aggregatorUrl,
        epochs: cfg.epochs,
      };

      // Parse speed: "10x" -> 10, "2" -> 2
      const speedStr = String(opts.speed).replace(/x$/i, "");
      const speed = parseFloat(speedStr);
      if (!isFinite(speed) || speed <= 0) {
        throw new Error(`invalid speed: ${opts.speed}`);
      }

      const anchor = await readAnchor(suiClient, anchorId);

      if (!anchor.latestBlobId || anchor.latestBlobId === "") {
        if (jsonMode) {
          jsonOut({ entries: [], message: "no checkpoints yet" });
        } else {
          console.log("(no checkpoints yet)");
        }
        return;
      }

      const jsonlText = await walrusFetchText(walrusCfg, anchor.latestBlobId);
      const entries = parseJsonl(jsonlText);

      if (entries.length === 0) {
        if (jsonMode) {
          jsonOut({ entries: [], message: "empty trace" });
        } else {
          console.log("(empty trace)");
        }
        return;
      }

      if (jsonMode) {
        // JSON mode: emit all entries as array with timing metadata
        jsonOut({
          anchorId,
          speed,
          entries,
          totalEntries: entries.length,
          durationMs: entries[entries.length - 1].ts - entries[0].ts,
        });
        return;
      }

      console.log(
        `replaying ${entries.length} entries at ${speed}x speed (Ctrl+C to stop)...`
      );
      console.log("");

      // Replay with real timing scaled by speed factor
      let prevTs = entries[0].ts;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];

        if (i > 0) {
          const realGap = e.ts - prevTs;
          const scaledGap = Math.floor(realGap / speed);
          // Cap individual gap at 3s to keep replay snappy even for idle periods
          const gap = Math.min(scaledGap, 3000);
          if (gap > 50) {
            await new Promise((resolve) => setTimeout(resolve, gap));
          }
        }
        prevTs = e.ts;

        const color = kindColor(e.kind);
        const bodySnippet = summarizeBody(e.body);
        console.log(
          `${String(e.seq).padStart(6, " ")}  ${fmtTs(e.ts)}  ${color}${e.kind.padEnd(11)}${RESET}  ${e.session}  ${bodySnippet}`
        );
      }

      console.log("\nreplay complete.");
    } catch (err) {
      console.error("[replay] failed:", err);
      process.exit(1);
    }
  });

// ──────────────────────────────────────────────────────────────────────────────
// checkpoint --stdin
// ──────────────────────────────────────────────────────────────────────────────

program
  .command("checkpoint")
  .description("Append JSONL entries from stdin, then checkpoint to Walrus + Sui")
  .option("--stdin", "Read JSONL entries from stdin")
  .option("--session <label>", "Session label for new entries", "cli-stdin")
  .option(
    "--seal",
    "Seal-encrypt the segment before publishing to Walrus. The on-chain root_hash is computed over the ciphertext blob bytes, so verify succeeds over the ciphertext WITHOUT decryption (integrity without disclosure)."
  )
  .action(async (opts) => {
    const globalOpts = program.opts();
    const jsonMode = Boolean(globalOpts.json);
    try {
      if (!opts.stdin) {
        throw new Error("--stdin is required (pipe JSONL to stdin)");
      }

      const cfg = readConfig(globalOpts.config);
      const anchorId = globalOpts.anchor ?? cfg.anchorId;
      const signer = loadSigner();
      const suiClient = makeSuiClient(cfg.network);
      const walrusCfg: WalrusConfig = {
        publisherUrl: cfg.publisherUrl,
        aggregatorUrl: cfg.aggregatorUrl,
        epochs: cfg.epochs,
      };

      // Read current anchor state to get the last seq and hash
      const anchor = await readAnchor(suiClient, anchorId);
      let seq = anchor.entryCount;
      let lastHash = anchor.rootHash === "" ? GENESIS_PREV : anchor.rootHash;

      // Read JSONL from stdin
      const rl = createInterface({ input: process.stdin });
      const inputLines: string[] = [];
      for await (const line of rl) {
        const trimmed = line.trim();
        if (trimmed) inputLines.push(trimmed);
      }

      if (inputLines.length === 0) {
        if (jsonMode) {
          jsonOut({ ok: true, appended: 0, message: "no input" });
        } else {
          console.log("(no input lines, nothing to checkpoint)");
        }
        return;
      }

      // Parse input: each line is either a raw body JSON or a full TraceEntry
      // If it has seq/hash fields, treat as pre-formed entry; otherwise treat as body
      const entries: TraceEntry[] = [];
      const session = opts.session as string;

      for (const line of inputLines) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          throw new Error(`[checkpoint] invalid JSON line: ${line.slice(0, 80)}`);
        }

        // If it looks like a pre-formed entry with all required fields, use it as-is
        if (
          "seq" in parsed &&
          "hash" in parsed &&
          "prev" in parsed &&
          "kind" in parsed &&
          "ts" in parsed
        ) {
          entries.push(parsed as unknown as TraceEntry);
          seq = (parsed["seq"] as number) + 1;
          lastHash = parsed["hash"] as string;
        } else {
          // Treat the whole object as a body; use "kind" field if present
          const kind = (parsed["kind"] as EntryKind) ?? "decision";
          const body = { ...parsed };
          delete body["kind"];
          const entry = buildEntry(seq, Date.now(), session, kind, body, lastHash);
          entries.push(entry);
          seq++;
          lastHash = entry.hash;
        }
      }

      const fromSeq = entries[0].seq;
      const toSeq = entries[entries.length - 1].seq + 1;

      const plaintextJsonl =
        entries.map((e) => JSON.stringify(e)).join("\n") + "\n";

      // The blob bytes that get published to Walrus and over which the on-chain
      // root_hash is computed. For --seal this is the serialized ciphertext; for
      // the default path it is the plaintext JSONL (root = last entry hash, the
      // existing per-entry chain semantics).
      let blobText: string;
      let rootHash: string;
      let sealed = false;

      if (opts.seal) {
        const sealPackageId = process.env["SEAL_POLICY_PACKAGE_ID"];
        const policyObjectId = process.env["SEAL_POLICY_OBJECT_ID"];
        if (!sealPackageId || !policyObjectId) {
          throw new Error(
            "[checkpoint] --seal requires SEAL_POLICY_PACKAGE_ID and SEAL_POLICY_OBJECT_ID in env/.env"
          );
        }
        const sealCfg: SealConfig = {
          packageId: sealPackageId,
          policyObjectId,
          threshold: Number(process.env["SEAL_THRESHOLD"] ?? "1"),
          network: cfg.network,
        };
        if (!jsonMode) {
          console.log(`[checkpoint] appended ${entries.length} entries (seq ${fromSeq}..${entries[entries.length - 1].seq})`);
          console.log("[checkpoint] Seal-encrypting segment...");
        }
        const sealClient = createSealClient(sealCfg);
        const seg = await sealEncryptSegment(
          sealClient,
          sealCfg,
          plaintextJsonl,
          fromSeq
        );
        blobText = serializeEncryptedSegment(seg);
        sealed = true;
        // root_hash = blake2b-256 over the ciphertext blob bytes. The verifier
        // recomputes this over the fetched blob and never has to decrypt.
        rootHash = blake2b256HexFromBytes(new TextEncoder().encode(blobText));
      } else {
        blobText = plaintextJsonl;
        rootHash = entries[entries.length - 1].hash;
        if (!jsonMode) {
          console.log(`[checkpoint] appended ${entries.length} entries (seq ${fromSeq}..${entries[entries.length - 1].seq})`);
        }
      }

      if (!jsonMode) {
        console.log("[checkpoint] publishing to Walrus...");
      }

      const blobId = await walrusPublish(walrusCfg, blobText);

      if (!jsonMode) {
        console.log(`[checkpoint] blob published: ${blobId}${sealed ? " (Seal-encrypted)" : ""}`);
        console.log("[checkpoint] anchoring on Sui...");
      }

      const anchorCfg = {
        network: cfg.network,
        packageId: cfg.packageId,
        anchorId,
        capId: cfg.capId,
        signer,
      };
      const digest = await submitCheckpoint(anchorCfg, suiClient, blobId, fromSeq, toSeq, rootHash);

      // Mirror the checkpoint into MemWal (Walrus Memory) when configured. This
      // is gated on MEMWAL_KEY + MEMWAL_ACCOUNT_ID; with neither set it no-ops.
      // When set but the relayer is unreachable it records a "skipped" reason
      // rather than failing the checkpoint.
      let memwal: unknown = undefined;
      const bridge = MemWalBridge.fromEnv();
      if (bridge) {
        const res = await bridge.rememberCheckpoint({
          anchorId,
          blobId,
          rootHash,
          fromSeq,
          toSeq,
          session: anchor.sessionCount ?? 0,
          agentId: cfg.agentId,
        });
        memwal = res;
        if (!jsonMode) {
          if (res.status === "remembered") {
            console.log(`[checkpoint] MemWal remembered: job=${res.jobId} namespace=${res.namespace}`);
          } else {
            console.log(`[checkpoint] MemWal skipped: ${res.reason}`);
          }
        }
        bridge.destroy();
      }

      const out = {
        ok: true,
        appended: entries.length,
        fromSeq,
        toSeq: toSeq - 1,
        rootHash,
        blobId,
        digest,
        sealed,
        ...(memwal ? { memwal } : {}),
      };

      if (jsonMode) {
        jsonOut(out);
      } else {
        console.log(`[checkpoint] anchored: tx digest=${digest}`);
        console.log(`[checkpoint] done: ${entries.length} entries, blob=${blobId}${sealed ? " (Seal-encrypted)" : ""}`);
      }
    } catch (err) {
      console.error("[checkpoint] failed:", err);
      process.exit(1);
    }
  });

// ──────────────────────────────────────────────────────────────────────────────
// recall <query>: semantic memory recall over verified MemTrace memory.
//
// Embeds the query and every candidate trace entry (cloud embeddings when
// MEMTRACE_EMBED_API_KEY / OPENROUTER_API_KEY is set, else a deterministic
// local embedding), ranks by cosine similarity blended with the producing
// agent's on-chain reputation, and returns the top-k. Each candidate segment is
// chain-verified and root-checked against its on-chain Checkpoint before its
// entries are eligible; unverified memory is refused unless --include-unverified.
// ──────────────────────────────────────────────────────────────────────────────

program
  .command("recall <query>")
  .description(
    "Semantic recall over verified agent memory: top-k past memories by meaning, " +
    "reputation-weighted, anchor + verification checked."
  )
  .option("--top <n>", "Number of results to return", "5")
  .option("--trust-weight <w>", "Reputation weight 0-1 (0=pure semantic)", "0.35")
  .option("--kind <kinds>", "Comma-separated entry kinds to restrict to (e.g. decision,state)")
  .option("--anchors <ids>", "Comma-separated source anchor IDs (skip discovery)")
  .option("--max-anchors <n>", "Max source anchors to scan in discovery", "12")
  .option("--include-unverified", "Include memories whose segment did not verify (default: refuse)")
  .action(async (query: string, opts) => {
    const globalOpts = program.opts();
    const jsonMode = Boolean(globalOpts.json);
    try {
      const cfg = readConfigReadOnly({
        configPath: globalOpts.config,
        anchorFlag: globalOpts.anchor,
        packageFlag: globalOpts.package,
      });
      const suiClient = makeSuiClient(cfg.network);
      const walrusCfg: WalrusConfig = {
        publisherUrl: cfg.publisherUrl,
        aggregatorUrl: cfg.aggregatorUrl,
        epochs: cfg.epochs,
      };

      const topK = Math.max(1, parseInt(String(opts.top), 10) || 5);
      const trustWeight = Math.max(0, Math.min(1, parseFloat(String(opts.trustWeight)) || 0.35));
      const kinds = opts.kind
        ? String(opts.kind).split(",").map((k: string) => k.trim()).filter(Boolean)
        : undefined;
      const anchorIds = opts.anchors
        ? String(opts.anchors).split(",").map((a: string) => a.trim()).filter(Boolean)
        : undefined;
      const maxAnchors = Math.max(1, parseInt(String(opts.maxAnchors), 10) || 12);
      const requireVerified = !opts.includeUnverified;

      const embed = loadEmbedConfig();
      // Sui upgrades preserve the original module address, so emitted events keep
      // the ORIGINAL package type forever. All event-type queries (Checkpoint)
      // must use the original id or they match zero events. Prefer the explicit
      // original env var, else the resolved packageId (which is the original in
      // the default .memtrace.json), and only fall back away from a v2/v3 id.
      const eventPackageId =
        process.env["MEMTRACE_PACKAGE_ID_ORIGINAL"] ?? cfg.packageId;
      const { results, candidateCount, backend } = await recallFromChain(
        suiClient,
        walrusCfg,
        eventPackageId,
        query,
        {
          topK,
          trustWeight,
          requireVerified,
          kinds,
          embed,
          gather: { maxAnchors, anchorIds },
        }
      );

      if (jsonMode) {
        jsonOut({
          query,
          backend,
          candidateCount,
          trustWeight,
          requireVerified,
          results: results.map((r) => ({
            seq: r.entry.seq,
            session: r.entry.session,
            kind: r.entry.kind,
            text: r.text,
            similarity: Math.round(r.similarity * 1000) / 1000,
            trustScore: r.trustScore,
            score: Math.round(r.score * 1000) / 1000,
            sourceAnchorId: r.sourceAnchorId,
            sourceAgentId: r.sourceAgentId,
            blobId: r.blobId,
            verified: r.verified,
            verifyReason: r.verifyReason ?? null,
          })),
        });
        return;
      }

      console.log(`\nrecall "${query}"`);
      console.log(
        `embeddings=${backend}  candidates=${candidateCount}  trustWeight=${trustWeight}  ` +
        `${requireVerified ? "verified-only" : "incl. unverified"}\n`
      );
      if (results.length === 0) {
        console.log("(no relevant verified memories found)");
        return;
      }
      results.forEach((r, i) => {
        const color = kindColor(r.entry.kind);
        const v = r.verified ? "\x1b[32mverified\x1b[0m" : "\x1b[31mUNVERIFIED\x1b[0m";
        console.log(
          `${i + 1}. ${color}[${r.entry.kind}]${RESET} seq=${r.entry.seq} ${r.entry.session}  ` +
          `score=${r.score.toFixed(3)} (sim=${r.similarity.toFixed(3)} trust=${r.trustScore}/100)  ${v}`
        );
        console.log(`   ${r.text.slice(0, 140)}`);
        console.log(
          `   agent="${r.sourceAgentId}" anchor=${r.sourceAnchorId.slice(0, 18)}... blob=${r.blobId.slice(0, 16)}...`
        );
        if (!r.verified && r.verifyReason) console.log(`   verify: ${r.verifyReason}`);
        console.log("");
      });
    } catch (err) {
      console.error("[recall] failed:", err instanceof Error ? err.message : err);
      process.exit(1);
    }
  });

// ──────────────────────────────────────────────────────────────────────────────
// diff: compare two sessions of the same trace (PRD 4.4)
// ──────────────────────────────────────────────────────────────────────────────

/**
 * Align two sessions entry-by-entry (position within session) and find the
 * first index where they diverge. Two entries are equal when kind and
 * canonical body match; seq/ts/session/hash naturally differ between runs.
 */
export function diffSessions(
  a: { kind: string; body: unknown; seq: number }[],
  b: { kind: string; body: unknown; seq: number }[]
): { index: number; reason: string } | null {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i].kind !== b[i].kind) {
      return { index: i, reason: `kind: ${a[i].kind} vs ${b[i].kind}` };
    }
    const ba = canonicalJson(a[i].body);
    const bb = canonicalJson(b[i].body);
    if (ba !== bb) {
      return { index: i, reason: "body differs" };
    }
  }
  if (a.length !== b.length) {
    return {
      index: n,
      reason: `length: session A has ${a.length} entries, session B has ${b.length}`,
    };
  }
  return null;
}

program
  .command("diff <sessionA> <sessionB>")
  .description(
    "First divergent entry between two sessions of this trace (e.g. diff s-3 s-4)"
  )
  .option("--context <n>", "entries of context to print around the divergence", "3")
  .action(async (sessionA: string, sessionB: string, opts) => {
    const globalOpts = program.opts();
    const jsonMode = Boolean(globalOpts.json);
    try {
      const cfg = readConfigReadOnly({
        configPath: globalOpts.config,
        anchorFlag: globalOpts.anchor,
        packageFlag: globalOpts.package,
      });
      const suiClient = makeSuiClient(cfg.network);
      const walrusCfg: WalrusConfig = {
        publisherUrl: cfg.publisherUrl,
        aggregatorUrl: cfg.aggregatorUrl,
        epochs: cfg.epochs,
      };

      // Gather every checkpointed segment for this anchor and merge by seq,
      // so sessions older than the latest blob are still diffable.
      const events = await queryCheckpointEvents(suiClient, cfg.packageId, cfg.anchorId, 200);
      const forAnchor = events.filter((e) => e.anchorId === cfg.anchorId);
      const bySeq = new Map<number, TraceEntry>();
      for (const ev of forAnchor) {
        try {
          const text = await walrusFetchText(walrusCfg, ev.blobId);
          for (const line of text.split("\n")) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const entry = JSON.parse(trimmed) as TraceEntry;
            bySeq.set(entry.seq, entry);
          }
        } catch (err) {
          // A blob may have expired on Walrus; say so and continue with the rest.
          console.error(`[diff] could not fetch blob ${ev.blobId} (skipping):`, err);
        }
      }
      const all = [...bySeq.values()].sort((x, y) => x.seq - y.seq);

      const sessions = new Set(all.map((e) => e.session));
      const pick = (label: string) => all.filter((e) => e.session === label);
      const entriesA = pick(sessionA);
      const entriesB = pick(sessionB);
      if (entriesA.length === 0 || entriesB.length === 0) {
        const missing = entriesA.length === 0 ? sessionA : sessionB;
        throw new Error(
          `[diff] no entries found for session "${missing}". Available sessions: ${[...sessions].join(", ")}`
        );
      }

      const divergence = diffSessions(entriesA, entriesB);

      if (jsonMode) {
        jsonOut({
          sessionA,
          sessionB,
          entriesA: entriesA.length,
          entriesB: entriesB.length,
          identical: divergence === null,
          divergence,
        });
        process.exit(divergence === null ? 0 : 1);
      }

      console.log(`session ${sessionA}: ${entriesA.length} entries`);
      console.log(`session ${sessionB}: ${entriesB.length} entries`);
      if (divergence === null) {
        console.log(`\nidentical: sessions match entry-for-entry (kind + body)`);
        process.exit(0);
      }
      const ctx = Math.max(0, parseInt(String(opts.context), 10) || 3);
      console.log(`\nfirst divergence at session index ${divergence.index} (${divergence.reason})\n`);
      const lo = Math.max(0, divergence.index - ctx);
      const hi = divergence.index + ctx;
      const cell = (e?: TraceEntry) =>
        e ? `seq=${e.seq} ${e.kind} ${JSON.stringify(e.body).slice(0, 48)}` : "(absent)";
      for (let i = lo; i <= hi; i++) {
        if (i >= entriesA.length && i >= entriesB.length) break;
        const marker = i === divergence.index ? ">>" : "  ";
        console.log(`${marker} [${i}] A: ${cell(entriesA[i])}`);
        console.log(`${marker}     B: ${cell(entriesB[i])}`);
      }
      process.exit(1);
    } catch (err) {
      console.error("[diff] failed:", err instanceof Error ? err.message : err);
      process.exit(2);
    }
  });

// ──────────────────────────────────────────────────────────────────────────────
// lineage [--anchor X]
// Walks artifact entries; for inputs with producedByAnchor/producedBySeq,
// recursively fetches the referenced anchor and verifies hash+blobId match.
// Prints ASCII DAG. --json emits the graph. Exit 1 on any broken edge.
// ──────────────────────────────────────────────────────────────────────────────

program
  .command("lineage")
  .description(
    "Verify artifact input-output lineage across pipeline stages; prints ASCII DAG"
  )
  .action(async () => {
    const globalOpts = program.opts();
    const jsonMode = Boolean(globalOpts.json);

    try {
      const cfg = readConfigReadOnly({
        configPath: globalOpts.config,
        anchorFlag: globalOpts.anchor,
        packageFlag: globalOpts.package,
      });

      const walrusCfg: WalrusConfig = {
        publisherUrl: cfg.publisherUrl,
        aggregatorUrl: cfg.aggregatorUrl,
        epochs: cfg.epochs,
      };

      // BFS: start from the root anchor, discover all producer anchors referenced
      // by input artifact entries. Re-use the package + walrus from global config
      // for all anchors (they live on the same network).
      const rootAnchorId = cfg.anchorId;
      const visited = new Set<string>();
      const queue: string[] = [rootAnchorId];
      const tracesByAnchor = new Map<string, TraceEntry[]>();

      while (queue.length > 0) {
        const anchorId = queue.shift()!;
        if (visited.has(anchorId)) continue;
        visited.add(anchorId);

        const suiClient = makeSuiClient(cfg.network);
        const anchor = await readAnchor(suiClient, anchorId);

        if (!anchor.latestBlobId || anchor.latestBlobId === "") {
          if (!jsonMode) {
            console.log(`[lineage] anchor ${anchorId.slice(0, 16)}... has no checkpoints yet`);
          }
          tracesByAnchor.set(anchorId, []);
          continue;
        }

        const jsonlText = await walrusFetchText(walrusCfg, anchor.latestBlobId);
        const entries = parseJsonl(jsonlText);
        tracesByAnchor.set(anchorId, entries);

        // Discover producer anchors referenced in input artifact entries
        for (const entry of entries) {
          if (entry.kind !== "artifact") continue;
          const body = entry.body as Record<string, unknown>;
          if (body["role"] !== "input") continue;
          const producerAnchor = body["producedByAnchor"];
          if (typeof producerAnchor === "string" && !visited.has(producerAnchor)) {
            queue.push(producerAnchor);
          }
        }
      }

      const graph = buildLineageGraph(tracesByAnchor);

      if (jsonMode) {
        // Serialize the graph: convert Map to arrays for JSON output
        const nodesArr = [...graph.nodes.entries()].map(([id, node]) => ({
          anchorId: id,
          artifactCount: node.artifacts.length,
          artifacts: node.artifacts.map((e) => ({
            seq: e.seq,
            body: e.body,
          })),
        }));
        jsonOut({
          rootAnchor: rootAnchorId,
          nodes: nodesArr,
          edges: graph.edges,
          allVerified: graph.allVerified,
          brokenEdgeCount: graph.brokenEdges.length,
        });
        process.exit(graph.allVerified ? 0 : 1);
      }

      console.log(renderLineageAscii(graph));
      process.exit(graph.allVerified ? 0 : 1);
    } catch (err) {
      const msg = String(err);
      if (program.opts().json) {
        jsonOut({ ok: false, reason: msg });
      } else {
        console.error("[lineage] failed:", err);
      }
      process.exit(1);
    }
  });

// ──────────────────────────────────────────────────────────────────────────────
// register: opt-in register the caller's anchor in the AgentRegistry
// ──────────────────────────────────────────────────────────────────────────────

program
  .command("register")
  .description(
    "Register this anchor in the on-chain AgentRegistry (opt-in identity, cap-gated)"
  )
  .option("--registry <id>", "AgentRegistry object ID (overrides REGISTRY_ID env)")
  .action(async (opts) => {
    const globalOpts = program.opts();
    const jsonMode = Boolean(globalOpts.json);
    try {
      const cfg = readConfig(globalOpts.config);
      const anchorId = globalOpts.anchor ?? cfg.anchorId;
      const capId = cfg.capId;
      const signer = loadSigner();

      // Registry ID resolution: --registry flag > REGISTRY_ID env > error
      const registryId =
        (opts.registry as string | undefined) ??
        process.env["REGISTRY_ID"];
      if (!registryId) {
        throw new Error(
          "[register] registry ID required: pass --registry <id> or set REGISTRY_ID in .env"
        );
      }

      const suiClient = makeSuiClient(cfg.network);
      const anchorCfg = {
        network: cfg.network,
        packageId: cfg.packageId,
        anchorId,
        capId,
        signer,
      };

      if (!jsonMode) {
        console.log(`[register] registering anchor ${anchorId} in registry ${registryId}...`);
      }

      const digest = await registerAnchor(anchorCfg, suiClient, registryId);

      const out = {
        ok: true,
        anchorId,
        registryId,
        digest,
      };

      if (jsonMode) {
        jsonOut(out);
      } else {
        console.log(`[register] done: tx digest=${digest}`);
        console.log(`[register] anchor ${anchorId} is now registered in the AgentRegistry`);
        console.log(`[register] tx: https://suiscan.xyz/testnet/tx/${digest}`);
      }
    } catch (err) {
      console.error("[register] failed:", err instanceof Error ? err.message : err);
      process.exit(1);
    }
  });

// ──────────────────────────────────────────────────────────────────────────────
// agents: list registry + Checkpoint-event-discovered agents (leaderboard)
// ──────────────────────────────────────────────────────────────────────────────

program
  .command("agents")
  .description(
    "List agents from the AgentRegistry (registered) and Checkpoint event discovery (all). " +
    "Track-record numbers are recomputed from chain, not self-reported."
  )
  .option("--registry <id>", "AgentRegistry object ID (overrides REGISTRY_ID env)")
  .option("--top <n>", "Max agents to show", "20")
  .action(async (opts) => {
    const globalOpts = program.opts();
    const jsonMode = Boolean(globalOpts.json);
    try {
      const cfg = readConfigReadOnly({
        configPath: globalOpts.config,
        anchorFlag: globalOpts.anchor,
        packageFlag: globalOpts.package,
      });

      const registryId =
        (opts.registry as string | undefined) ??
        process.env["REGISTRY_ID"];

      const suiClient = makeSuiClient(cfg.network);
      const topN = Math.max(1, parseInt(String(opts.top), 10) || 20);

      // 1. Get registered agents from AgentRegistry events
      const registeredEntries = registryId
        ? await queryRegisteredEvents(suiClient, cfg.packageId, 100).catch((err) => {
            console.error("[agents] registry query failed (continuing with event discovery):", err);
            return [];
          })
        : [];
      const registeredIds = new Set(
        registeredEntries.map((e) => e.anchorId.toLowerCase().replace(/^0x/, ""))
      );

      // 2. Discover all anchors from Checkpoint events (bounded at 500 events)
      const checkpointEvents = await queryAllCheckpointEvents(
        suiClient,
        cfg.packageId,
        500
      ).catch((err) => {
        console.error("[agents] checkpoint event discovery failed:", err);
        return [];
      });

      // Group by anchor
      const byAnchor = new Map<string, {
        checkpointCount: number;
        latestTs: number;
        firstTs: number;
        latestToSeq: number;
      }>();
      for (const ev of checkpointEvents) {
        const aid = ev.anchorId.toLowerCase().replace(/^0x/, "");
        const existing = byAnchor.get(aid);
        if (existing) {
          existing.checkpointCount++;
          if (ev.ts > existing.latestTs) {
            existing.latestTs = ev.ts;
            existing.latestToSeq = ev.toSeq;
          }
          if (ev.ts < existing.firstTs) existing.firstTs = ev.ts;
        } else {
          byAnchor.set(aid, {
            checkpointCount: 1,
            latestTs: ev.ts,
            firstTs: ev.ts,
            latestToSeq: ev.toSeq,
          });
        }
      }

      // Also include registered anchors that may not have Checkpoint events on this package yet
      for (const entry of registeredEntries) {
        const aid = entry.anchorId.toLowerCase().replace(/^0x/, "");
        if (!byAnchor.has(aid)) {
          byAnchor.set(aid, { checkpointCount: 0, latestTs: entry.registeredMs, firstTs: entry.registeredMs, latestToSeq: 0 });
        }
      }

      // Sort by latestToSeq descending (most active first)
      const sorted = Array.from(byAnchor.entries())
        .sort((a, b) => b[1].latestToSeq - a[1].latestToSeq)
        .slice(0, topN);

      // Build result rows
      const rows = await Promise.all(
        sorted.map(async ([aidNorm, stats]) => {
          const anchorId = `0x${aidNorm}`;
          const regEntry = registeredEntries.find(
            (e) => e.anchorId.toLowerCase().replace(/^0x/, "") === aidNorm
          );
          const registered = registeredIds.has(aidNorm);

          // Read live anchor state (best effort)
          let agentId = regEntry?.agentId ?? "";
          let entryCount = stats.latestToSeq;
          let sessionCount = 0;
          try {
            const anchorState = await readAnchor(suiClient, anchorId);
            agentId = agentId || anchorState.agentId;
            entryCount = anchorState.entryCount;
            sessionCount = anchorState.sessionCount;
          } catch {
            // Anchor may not exist on this package; use event data
          }

          return {
            anchorId,
            agentId,
            entryCount,
            sessionCount,
            checkpointCount: stats.checkpointCount,
            latestActivityMs: stats.latestTs,
            registered,
            registeredMs: regEntry?.registeredMs ?? null,
            owner: regEntry?.owner ?? null,
          };
        })
      );

      if (jsonMode) {
        jsonOut({
          packageId: cfg.packageId,
          registryId: registryId ?? null,
          totalDiscovered: byAnchor.size,
          registeredCount: registeredEntries.length,
          agents: rows,
        });
        return;
      }

      // Human-readable table
      console.log(`\nAgents on ${cfg.packageId.slice(0, 20)}...`);
      if (registryId) {
        console.log(`Registry: ${registryId.slice(0, 20)}... (${registeredEntries.length} registered)`);
      }
      console.log(
        `Discovered: ${byAnchor.size} anchors via Checkpoint events (showing top ${rows.length})\n`
      );
      console.log(
        `${"Anchor".padEnd(20)}  ${"AgentId".padEnd(28)}  ${"Entries".padStart(7)}  ${"CPs".padStart(4)}  ${"Registered".padEnd(10)}`
      );
      console.log("─".repeat(90));
      for (const row of rows) {
        const addr = row.anchorId.slice(0, 18) + "...";
        const aid = (row.agentId || "(unknown)").slice(0, 26).padEnd(28);
        const badge = row.registered ? "[reg]" : "     ";
        const lastSeen = new Date(row.latestActivityMs).toISOString().slice(0, 10);
        console.log(
          `${addr.padEnd(20)}  ${aid}  ${String(row.entryCount).padStart(7)}  ${String(row.checkpointCount).padStart(4)}  ${badge} ${lastSeen}`
        );
      }
      console.log("");
      if (!registryId) {
        console.log("(pass --registry <id> or set REGISTRY_ID to see registered badges)");
      }
    } catch (err) {
      console.error("[agents] failed:", err instanceof Error ? err.message : err);
      process.exit(1);
    }
  });

// ──────────────────────────────────────────────────────────────────────────────
// Parse
// ──────────────────────────────────────────────────────────────────────────────

// Only parse when executed as the CLI entry point, not when imported by tests.
const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  program.parseAsync(process.argv).catch((err) => {
    console.error("[memtrace] unhandled error:", err);
    process.exit(1);
  });
}
