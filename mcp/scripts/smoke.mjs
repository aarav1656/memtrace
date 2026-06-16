#!/usr/bin/env node
/**
 * mcp/scripts/smoke.mjs
 *
 * Integration smoke test for the MemTrace MCP server.
 * Spawns the built server as a child process, drives a raw MCP stdio handshake,
 * and asserts memtrace_verify returns ok:true against the live testnet anchor.
 *
 * Usage:
 *   node mcp/scripts/smoke.mjs
 *   # or with timeout:
 *   timeout 300 node mcp/scripts/smoke.mjs
 *
 * Environment (can be set in .env or shell):
 *   MEMTRACE_PACKAGE_ID   (default: testnet deployment)
 *   TRACE_ANCHOR_ID       (default: testnet demo anchor)
 *   WALRUS_AGGREGATOR     (default: testnet aggregator)
 */

import { spawn } from "child_process";
import { createInterface } from "readline";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { existsSync, readFileSync } from "fs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "../..");
const SERVER_BIN = join(__dirname, "../dist/index.js");

// ── Load .env from repo root ──────────────────────────────────────────────────

const envPath = join(REPO_ROOT, ".env");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}

// ── Defaults for the live testnet anchor ─────────────────────────────────────

const ANCHOR_ID =
  process.env["TRACE_ANCHOR_ID"] ??
  "0x493fd61378b0a0fd45bdbacaff5e08d7664467b82d65df2f6f6fe441f26b9b58";

const PACKAGE_ID =
  process.env["MEMTRACE_PACKAGE_ID"] ??
  "0xe5f1c042ecadc81f26009a07c6cc7627a593eb2674dc77988aa2de16e8072647";

const AGGREGATOR =
  process.env["WALRUS_AGGREGATOR"] ??
  "https://aggregator.walrus-testnet.walrus.space";

// ── Verify server binary exists ───────────────────────────────────────────────

if (!existsSync(SERVER_BIN)) {
  console.error(`[smoke] Server binary not found: ${SERVER_BIN}`);
  console.error("[smoke] Run 'pnpm --filter @memtrace/mcp build' first.");
  process.exit(1);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

let msgId = 1;

function makeRequest(method, params) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: msgId++,
    method,
    params,
  }) + "\n";
}

function makeNotification(method, params) {
  return JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log("[smoke] spawning memtrace-mcp server...");

  const env = {
    ...process.env,
    MEMTRACE_PACKAGE_ID: PACKAGE_ID,
    TRACE_ANCHOR_ID: ANCHOR_ID,
    WALRUS_AGGREGATOR: AGGREGATOR,
    WALRUS_PUBLISHER: process.env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space",
    SUI_NETWORK: process.env["SUI_NETWORK"] ?? "testnet",
  };

  const child = spawn("node", [SERVER_BIN], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  // Collect stderr for diagnostics
  child.stderr.on("data", (chunk) => {
    process.stderr.write(`[server] ${chunk}`);
  });

  child.on("error", (err) => {
    console.error("[smoke] failed to spawn server:", err);
    process.exit(1);
  });

  // Set up line reader on stdout
  const rl = createInterface({ input: child.stdout });
  const responses = [];
  const pending = new Map(); // id -> { resolve, reject }

  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      console.error("[smoke] non-JSON line from server:", line);
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    } else {
      // notification or unmatched
      responses.push(msg);
    }
  });

  function send(msg) {
    child.stdin.write(msg);
  }

  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = msgId - 1; // will be used by makeRequest below
      const msg = makeRequest(method, params);
      const usedId = msgId - 1; // msgId was already incremented
      // We track the id before making the request call since makeRequest increments msgId
      pending.set(usedId, { resolve, reject });
      send(msg);
    });
  }

  // Proper id tracking: capture id BEFORE calling makeRequest
  function sendRequest(method, params) {
    const id = msgId;
    return new Promise((resolve, reject) => {
      const msg = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      msgId++;
      pending.set(id, { resolve, reject });
      send(msg);
    });
  }

  // Timeout wrapper
  function withTimeout(promise, ms, label) {
    return Promise.race([
      promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`[smoke] timeout after ${ms}ms: ${label}`)), ms)
      ),
    ]);
  }

  try {
    // ── Step 1: initialize ──────────────────────────────────────────────────
    console.log("[smoke] step 1: initialize");
    const initResp = await withTimeout(
      sendRequest("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "smoke-test", version: "0.0.1" },
      }),
      15000,
      "initialize"
    );

    if (initResp.error) {
      throw new Error(`initialize failed: ${JSON.stringify(initResp.error)}`);
    }
    console.log("[smoke] initialize ok, server version:", initResp.result?.serverInfo?.version);

    // Send initialized notification
    send(makeNotification("notifications/initialized", {}));

    // ── Step 2: tools/list ──────────────────────────────────────────────────
    console.log("[smoke] step 2: tools/list");
    const listResp = await withTimeout(
      sendRequest("tools/list", {}),
      10000,
      "tools/list"
    );

    if (listResp.error) {
      throw new Error(`tools/list failed: ${JSON.stringify(listResp.error)}`);
    }

    const tools = listResp.result?.tools ?? [];
    const toolNames = tools.map((t) => t.name);
    console.log("[smoke] tools exposed:", toolNames.join(", "));

    const expectedTools = [
      "memtrace_resume",
      "memtrace_log",
      "memtrace_show",
      "memtrace_verify",
      "memtrace_append",
      "memtrace_checkpoint",
    ];

    for (const name of expectedTools) {
      if (!toolNames.includes(name)) {
        throw new Error(`missing expected tool: ${name}`);
      }
    }
    console.log("[smoke] all 6 expected tools present");

    // ── Step 3: tools/call memtrace_verify ──────────────────────────────────
    console.log(`[smoke] step 3: tools/call memtrace_verify anchor=${ANCHOR_ID}`);
    const verifyResp = await withTimeout(
      sendRequest("tools/call", {
        name: "memtrace_verify",
        arguments: { anchorId: ANCHOR_ID },
      }),
      120000, // up to 2 min for Walrus + Sui fetch
      "memtrace_verify"
    );

    if (verifyResp.error) {
      throw new Error(`memtrace_verify rpc error: ${JSON.stringify(verifyResp.error)}`);
    }

    const content = verifyResp.result?.content;
    if (!content || content.length === 0) {
      throw new Error("memtrace_verify returned no content");
    }

    const resultText = content[0].text;
    console.log("[smoke] memtrace_verify raw result:", resultText);

    let verifyResult;
    try {
      verifyResult = JSON.parse(resultText);
    } catch {
      throw new Error(`memtrace_verify returned non-JSON: ${resultText}`);
    }

    if (!verifyResult.ok) {
      throw new Error(
        `memtrace_verify returned ok:false — badSeq=${verifyResult.badSeq} reason=${verifyResult.reason}`
      );
    }

    const entryCount = verifyResult.entryCount;
    console.log(`[smoke] verify PASSED: ok=true entryCount=${entryCount}`);

    if (entryCount < 100) {
      console.warn(`[smoke] WARNING: expected >= 100 entries, got ${entryCount}`);
    } else {
      console.log(`[smoke] entry count assertion passed: ${entryCount} >= 100`);
    }

    // ── Step 4: tools/call memtrace_resume ──────────────────────────────────
    console.log("[smoke] step 4: tools/call memtrace_resume");
    const resumeResp = await withTimeout(
      sendRequest("tools/call", {
        name: "memtrace_resume",
        arguments: { anchorId: ANCHOR_ID, tailCount: 5 },
      }),
      60000,
      "memtrace_resume"
    );

    if (resumeResp.error) {
      throw new Error(`memtrace_resume rpc error: ${JSON.stringify(resumeResp.error)}`);
    }

    const resumeContent = resumeResp.result?.content?.[0]?.text;
    const resumeResult = JSON.parse(resumeContent);
    console.log("[smoke] memtrace_resume ok:", {
      entryCount: resumeResult.entryCount,
      sessionCount: resumeResult.sessionCount,
      tailLength: resumeResult.tail?.length,
    });

    console.log("\n[smoke] ALL GATES PASSED");
    console.log("  tools exposed:", expectedTools.join(", "));
    console.log("  verify ok:", true);
    console.log("  entryCount:", verifyResult.entryCount);
    console.log("  rootHash:", verifyResult.rootHash);
    console.log("  blobId:", verifyResult.blobId);
    console.log("  anchorId:", ANCHOR_ID);

  } finally {
    child.stdin.end();
    child.kill();
  }
}

main().catch((err) => {
  console.error("[smoke] FAILED:", err.message);
  process.exit(1);
});
