#!/usr/bin/env node
/**
 * create-memtrace-agent
 *
 * Scaffolds a MemTrace-instrumented agent project.
 *
 * Usage:
 *   npx create-memtrace-agent my-agent
 *   npx create-memtrace-agent my-agent --agent-id my-agent --network testnet --yes
 *   npx create-memtrace-agent my-agent --agent-id my-agent --network testnet --yes --init
 *
 * Flags:
 *   --agent-id <name>   Agent label for the on-chain anchor (default: derived from dir name)
 *   --network <net>     testnet | mainnet (default: testnet)
 *   --yes               Skip all prompts, use defaults
 *   --init              After scaffolding: run anchor creation on Sui testnet using the local
 *                       keystore (~/.sui/sui_config/sui.keystore) and write IDs into .env
 */

import {
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
} from "fs";
import { join, resolve, basename, dirname } from "path";
import { createInterface } from "readline";
import { pathToFileURL } from "url";

// ─── constants ──────────────────────────────────────────────────────────────

const PACKAGE_ID = "0xe5f1c042ecadc81f26009a07c6cc7627a593eb2674dc77988aa2de16e8072647";
const WALRUS_PUBLISHER = "https://publisher.walrus-testnet.walrus.space";
const WALRUS_AGGREGATOR = "https://aggregator.walrus-testnet.walrus.space";
const DEFAULT_NETWORK = "testnet";

// Absolute path to the local @memtrace/core package (for pre-publish local dep).
// When this scaffolder is installed from npm, change to a real semver "^0.1.0".
// create/dist/index.js -> create/ -> memtrace/ -> sdk/
const CORE_SDK_PATH = resolve(dirname(new URL(import.meta.url).pathname), "../../sdk");

// ─── arg parsing ────────────────────────────────────────────────────────────

interface CliArgs {
  targetDir: string;
  agentId: string | null;
  network: "testnet" | "mainnet";
  yes: boolean;
  init: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args = argv.slice(2); // skip node + script
  let targetDir = "";
  let agentId: string | null = null;
  let network: "testnet" | "mainnet" = DEFAULT_NETWORK;
  let yes = false;
  let init = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--agent-id") {
      agentId = args[++i] ?? null;
    } else if (a === "--network") {
      const n = args[++i];
      if (n !== "testnet" && n !== "mainnet") {
        console.error(`[create] --network must be testnet or mainnet, got: ${n}`);
        process.exit(1);
      }
      network = n;
    } else if (a === "--yes" || a === "-y") {
      yes = true;
    } else if (a === "--init") {
      init = true;
    } else if (!a.startsWith("--")) {
      targetDir = a;
    }
  }

  return { targetDir, agentId, network, yes, init };
}

// ─── readline prompt helper ──────────────────────────────────────────────────

function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

// ─── anchor creation ─────────────────────────────────────────────────────────

interface AnchorResult {
  anchorId: string;
  capId: string;
  digest: string;
}

async function createAnchor(
  agentId: string,
  network: "testnet" | "mainnet",
  packageId: string
): Promise<AnchorResult> {
  const { readFileSync } = await import("fs");
  const { join } = await import("path");
  const { SuiClient, getFullnodeUrl } = await import("@mysten/sui/client");
  const { Transaction } = await import("@mysten/sui/transactions");
  const { Ed25519Keypair } = await import("@mysten/sui/keypairs/ed25519");

  const keystorePath =
    process.env["SUI_KEYSTORE_PATH"] ??
    join(process.env["HOME"] ?? "/root", ".sui/sui_config/sui.keystore");

  const keyIndex = Number(process.env["SUI_KEY_INDEX"] ?? "1");

  const raw = readFileSync(keystorePath, "utf-8");
  const keys: string[] = JSON.parse(raw);
  if (keys.length === 0) throw new Error("[create] keystore is empty");
  const key = keys[keyIndex] as string;
  const keyBytes = Buffer.from(key, "base64");
  const privBytes = keyBytes.slice(1); // skip flag byte
  const signer = Ed25519Keypair.fromSecretKey(privBytes);

  const suiClient = new SuiClient({ url: getFullnodeUrl(network) });
  const address = signer.getPublicKey().toSuiAddress();
  console.log(`[create] sender address: ${address}`);
  console.log(`[create] creating on-chain anchor for "${agentId}" on ${network}...`);

  // trace::create(agent_id: String, clock: &Clock, ctx: &mut TxContext)
  // Clock is a Sui system shared object at address 0x6.
  const SUI_CLOCK = "0x6";
  const tx = new Transaction();
  tx.moveCall({
    target: `${packageId}::trace::create`,
    arguments: [tx.pure.string(agentId), tx.object(SUI_CLOCK)],
  });

  const result = await suiClient.signAndExecuteTransaction({
    signer,
    transaction: tx,
    options: { showEffects: true, showObjectChanges: true },
  });

  if (result.effects?.status?.status !== "success") {
    throw new Error(
      `[create] Sui tx failed: ${JSON.stringify(result.effects?.status)}`
    );
  }

  let anchorId = "";
  let capId = "";

  for (const change of result.objectChanges ?? []) {
    if (change.type === "created") {
      const objType = (change as { objectType?: string }).objectType ?? "";
      if (objType.includes("::trace::TraceAnchor")) {
        anchorId = (change as { objectId: string }).objectId;
      } else if (objType.includes("::trace::TraceCap")) {
        capId = (change as { objectId: string }).objectId;
      }
    }
  }

  if (!anchorId || !capId) {
    throw new Error(
      `[create] could not find anchor/cap in tx: ${JSON.stringify(result.objectChanges)}`
    );
  }

  return { anchorId, capId, digest: result.digest };
}

// ─── keystore detection ───────────────────────────────────────────────────────

function hasKeystore(): boolean {
  const keystorePath =
    process.env["SUI_KEYSTORE_PATH"] ??
    join(process.env["HOME"] ?? "/root", ".sui/sui_config/sui.keystore");
  if (!existsSync(keystorePath)) return false;
  try {
    const raw = readFileSync(keystorePath, "utf-8");
    const keys: string[] = JSON.parse(raw);
    return keys.length > 0;
  } catch (err) {
    console.error("[create] could not parse keystore at " + keystorePath + ":", err);
    return false;
  }
}

// ─── file generation helpers ─────────────────────────────────────────────────

function makePackageJson(
  dirName: string,
  coreDep: string
): string {
  return JSON.stringify(
    {
      name: dirName,
      version: "0.1.0",
      type: "module",
      scripts: {
        build: "npx tsc",
        start: "node dist/agent.js",
        init: "node dist/init.js",
      },
      dependencies: {
        "@memtrace/core": coreDep,
        "@mysten/sui": "^1.0.0",
      },
      devDependencies: {
        "@types/node": "^20.19.42",
        typescript: "^5.3.0",
      },
    },
    null,
    2
  ) + "\n";
}

function makeTsConfig(): string {
  return (
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          lib: ["ES2022"],
          module: "ESNext",
          moduleResolution: "bundler",
          skipLibCheck: true,
          esModuleInterop: true,
          allowSyntheticDefaultImports: true,
          strict: true,
          noImplicitAny: true,
          strictNullChecks: true,
          resolveJsonModule: true,
          declaration: true,
          sourceMap: true,
          outDir: "./dist",
          rootDir: "./src",
        },
        include: ["src"],
        exclude: ["node_modules", "dist"],
      },
      null,
      2
    ) + "\n"
  );
}

function makeDotEnvExample(agentId: string, network: string): string {
  return `# MemTrace agent environment configuration
# Copy this file to .env and fill in the values after running: npm run init

SUI_NETWORK=${network}
MEMTRACE_PACKAGE_ID=${PACKAGE_ID}

# Populated by: npm run init
TRACE_ANCHOR_ID=
TRACE_CAP_ID=

WALRUS_PUBLISHER=${WALRUS_PUBLISHER}
WALRUS_AGGREGATOR=${WALRUS_AGGREGATOR}
WALRUS_EPOCHS=15

AGENT_ID=${agentId}

# Path to your Sui keystore (default: ~/.sui/sui_config/sui.keystore)
# SUI_KEYSTORE_PATH=
# Which key index to use (0-indexed, default: 1)
# SUI_KEY_INDEX=1
`;
}

function makeDotGitignore(): string {
  return `.env
node_modules/
dist/
.memtrace-spill.jsonl
`;
}

function makeInitTs(): string {
  return `#!/usr/bin/env node
/**
 * init.ts - Create a new on-chain TraceAnchor for this agent.
 *
 * Run once:
 *   npm run build && npm run init
 *
 * Reads credentials from .env, calls memtrace::trace::create on Sui,
 * then writes TRACE_ANCHOR_ID and TRACE_CAP_ID back into .env.
 */

import { readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";
import { SuiClient, getFullnodeUrl } from "@mysten/sui/client";
import { Transaction } from "@mysten/sui/transactions";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";

function loadEnv(dir = process.cwd()): Record<string, string> {
  const envPath = join(dir, ".env");
  if (!existsSync(envPath)) return {};
  const env: Record<string, string> = {};
  for (const line of readFileSync(envPath, "utf-8").split("\\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return env;
}

function patchEnv(envPath: string, patches: Record<string, string>): void {
  let content = existsSync(envPath) ? readFileSync(envPath, "utf-8") : "";
  for (const [key, value] of Object.entries(patches)) {
    const re = new RegExp(\`^(\${key})=.*$\`, "m");
    if (re.test(content)) {
      content = content.replace(re, \`$1=\${value}\`);
    } else {
      content += \`\\n\${key}=\${value}\\n\`;
    }
  }
  writeFileSync(envPath, content, "utf-8");
}

function loadSigner(env: Record<string, string>): Ed25519Keypair {
  const keystorePath =
    env["SUI_KEYSTORE_PATH"] ??
    join(process.env["HOME"] ?? "/root", ".sui/sui_config/sui.keystore");
  const keyIndex = Number(env["SUI_KEY_INDEX"] ?? "1");
  const raw = readFileSync(keystorePath, "utf-8");
  const keys: string[] = JSON.parse(raw);
  if (keys.length === 0) throw new Error("[init] keystore is empty");
  const key = keys[keyIndex] as string;
  const keyBytes = Buffer.from(key, "base64");
  return Ed25519Keypair.fromSecretKey(keyBytes.slice(1));
}

async function main(): Promise<void> {
  const env = loadEnv();
  const network = (env["SUI_NETWORK"] ?? "testnet") as "testnet" | "mainnet";
  const packageId = env["MEMTRACE_PACKAGE_ID"];
  const agentId = env["AGENT_ID"] ?? "my-agent";

  if (!packageId) {
    console.error("[init] MEMTRACE_PACKAGE_ID not set in .env");
    process.exit(1);
  }

  const signer = loadSigner(env);
  const address = signer.getPublicKey().toSuiAddress();
  console.log(\`[init] sender: \${address}\`);
  console.log(\`[init] creating anchor for "\${agentId}" on \${network}...\`);

  const suiClient = new SuiClient({ url: getFullnodeUrl(network) });
  // trace::create(agent_id: String, clock: &Clock, ctx)
  // Clock is a Sui system shared object at address 0x6.
  const tx = new Transaction();
  tx.moveCall({
    target: \`\${packageId}::trace::create\`,
    arguments: [tx.pure.string(agentId), tx.object("0x6")],
  });

  const result = await suiClient.signAndExecuteTransaction({
    signer,
    transaction: tx,
    options: { showEffects: true, showObjectChanges: true },
  });

  if (result.effects?.status?.status !== "success") {
    throw new Error(\`[init] tx failed: \${JSON.stringify(result.effects?.status)}\`);
  }

  let anchorId = "";
  let capId = "";
  for (const change of result.objectChanges ?? []) {
    if (change.type === "created") {
      const objType = (change as { objectType?: string }).objectType ?? "";
      if (objType.includes("::trace::TraceAnchor")) {
        anchorId = (change as { objectId: string }).objectId;
      } else if (objType.includes("::trace::TraceCap")) {
        capId = (change as { objectId: string }).objectId;
      }
    }
  }

  if (!anchorId || !capId) {
    throw new Error(\`[init] could not find anchor/cap in tx\`);
  }

  console.log(\`[init] anchor:  \${anchorId}\`);
  console.log(\`[init] cap:     \${capId}\`);
  console.log(\`[init] digest:  \${result.digest}\`);

  const envPath = join(process.cwd(), ".env");
  patchEnv(envPath, { TRACE_ANCHOR_ID: anchorId, TRACE_CAP_ID: capId });
  console.log(\`[init] wrote TRACE_ANCHOR_ID + TRACE_CAP_ID to .env\`);
  console.log(\`[init] next: npm run start\`);
}

main().catch((err) => {
  console.error("[init] failed:", err);
  process.exit(1);
});
`;
}

function makeAgentTs(agentId: string): string {
  return `#!/usr/bin/env node
/**
 * agent.ts - MemTrace-instrumented example agent loop.
 *
 * This agent:
 *   1. Reads anchor IDs from .env
 *   2. Opens a MemTrace session (resumes from last checkpoint)
 *   3. Appends observation/decision entries every few seconds
 *   4. Auto-checkpoints to Walrus + Sui on an interval
 *   5. Handles SIGINT gracefully: final checkpoint then exit
 *
 * Run:
 *   npm run build && npm start
 */

import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { MemTrace } from "@memtrace/core";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";

// ─── env loader ─────────────────────────────────────────────────────────────

function loadEnv(dir = process.cwd()): Record<string, string> {
  const envPath = join(dir, ".env");
  if (!existsSync(envPath)) return {};
  const env: Record<string, string> = {};
  for (const line of readFileSync(envPath, "utf-8").split("\\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return env;
}

function require(k: string, env: Record<string, string>): string {
  const v = env[k];
  if (!v) throw new Error(\`[agent] missing env var: \${k} (run: npm run init)\`);
  return v;
}

function loadSigner(env: Record<string, string>): Ed25519Keypair {
  const keystorePath =
    env["SUI_KEYSTORE_PATH"] ??
    join(process.env["HOME"] ?? "/root", ".sui/sui_config/sui.keystore");
  const keyIndex = Number(env["SUI_KEY_INDEX"] ?? "1");
  const raw = readFileSync(keystorePath, "utf-8");
  const keys: string[] = JSON.parse(raw);
  if (keys.length === 0) throw new Error("[agent] keystore is empty");
  const key = keys[keyIndex] as string;
  const keyBytes = Buffer.from(key, "base64");
  return Ed25519Keypair.fromSecretKey(keyBytes.slice(1));
}

// ─── agent observe/decide (REAL data) ────────────────────────────────────────
//
// This starter agent watches a real market signal. observe() fetches the live
// SUI/USD price from CoinGecko (no API key required); decide() runs a simple
// momentum rule over a rolling price window. Replace these two functions with
// your own data source and policy - the MemTrace wiring below is unchanged.

let agentStep = 0;
const priceWindow: number[] = []; // rolling SUI/USD prices, most recent last

async function observe(): Promise<Record<string, unknown>> {
  agentStep++;
  const url =
    "https://api.coingecko.com/api/v3/simple/price?ids=sui&vs_currencies=usd&include_24hr_change=true";
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) {
    throw new Error(\`[agent] CoinGecko HTTP \${res.status}\`);
  }
  const data = (await res.json()) as {
    sui?: { usd?: number; usd_24h_change?: number };
  };
  const price = data.sui?.usd;
  if (typeof price !== "number") {
    throw new Error("[agent] CoinGecko response missing sui.usd");
  }
  priceWindow.push(price);
  if (priceWindow.length > 20) priceWindow.shift();
  return {
    step: agentStep,
    ts: Date.now(),
    source: "coingecko",
    ticker: "SUI/USD",
    price,
    change24h: data.sui?.usd_24h_change ?? null,
    window_size: priceWindow.length,
  };
}

function sma(values: number[], n: number): number {
  if (values.length < n) return 0;
  const w = values.slice(-n);
  return w.reduce((a, b) => a + b, 0) / w.length;
}

function decide(obs: Record<string, unknown>): Record<string, unknown> {
  const price = obs["price"] as number;
  const fast = sma(priceWindow, 3);
  const slow = sma(priceWindow, 10);
  // Confidence scales with how far the windows have diverged (capped at 1).
  const spread = slow > 0 ? Math.min(Math.abs(fast - slow) / slow, 1) : 0;
  let action = "hold";
  if (slow > 0 && fast > slow) action = "lean_long";
  else if (slow > 0 && fast < slow) action = "lean_short";
  return {
    step: agentStep,
    action,
    price,
    sma_fast: Number(fast.toFixed(6)),
    sma_slow: Number(slow.toFixed(6)),
    confidence: Number((0.5 + spread / 2).toFixed(4)),
    reason:
      slow === 0
        ? "warming up price window"
        : \`fast SMA \${fast > slow ? "above" : "below"} slow SMA\`,
  };
}

// ─── main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const env = loadEnv();

  const network = (env["SUI_NETWORK"] ?? "testnet") as "testnet" | "mainnet";
  const packageId = require("MEMTRACE_PACKAGE_ID", env);
  const anchorId = require("TRACE_ANCHOR_ID", env);
  const capId = require("TRACE_CAP_ID", env);
  const agentId = env["AGENT_ID"] ?? "${agentId}";
  const walrus = {
    publisherUrl: env["WALRUS_PUBLISHER"] ?? "https://publisher.walrus-testnet.walrus.space",
    aggregatorUrl: env["WALRUS_AGGREGATOR"] ?? "https://aggregator.walrus-testnet.walrus.space",
    epochs: Number(env["WALRUS_EPOCHS"] ?? "15"),
  };

  const signer = loadSigner(env);
  console.log(\`[agent] starting "\${agentId}" on \${network}\`);
  console.log(\`[agent] anchor: \${anchorId}\`);

  // Open (or resume) MemTrace session.
  // intervalMs: auto-checkpoint every 30s for demo; increase for production.
  const trace = await MemTrace.open({
    suiNetwork: network,
    anchorId,
    capId,
    signer,
    walrus,
    packageId,
    startSession: true,
    intervalMs: 30_000,
    maxBufferSize: 50,
  });

  console.log("[agent] trace session open. Ctrl+C to stop.");

  // Graceful shutdown: flush remaining entries on SIGINT.
  let shuttingDown = false;
  process.on("SIGINT", () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("\\n[agent] SIGINT received, flushing final checkpoint...");
    trace.flush().then((r) => {
      if (r) {
        console.log(\`[agent] final checkpoint: blob=\${r.blobId} digest=\${r.digest}\`);
      } else {
        console.log("[agent] no buffered entries to flush.");
      }
      process.exit(0);
    }).catch((err) => {
      console.error("[agent] flush error:", err);
      process.exit(1);
    });
  });

  // Agent loop: observe -> decide -> trace. CoinGecko's free tier is rate
  // limited, so poll every 15s. A fetch failure is logged as an error entry and
  // the loop continues (no silent catch).
  const loopIntervalMs = 15_000;
  const loop = setInterval(async () => {
    if (shuttingDown) return;
    try {
      const obs = await observe();
      trace.append({ kind: "observation", body: obs });
      console.log(\`[agent] step \${agentStep} observation: \${obs["ticker"]}=\${obs["price"]}\`);

      const dec = decide(obs);
      trace.append({ kind: "decision", body: dec });
      console.log(\`[agent] step \${agentStep} decision: \${dec["action"]} (conf \${dec["confidence"]})\`);
    } catch (err) {
      console.error("[agent] observe/decide failed:", err);
      trace.append({
        kind: "error",
        body: { step: agentStep, message: String(err) },
      });
    }
  }, loopIntervalMs);

  // Keep the process alive (setInterval already does this, but be explicit).
  loop.ref();
}

main().catch((err) => {
  console.error("[agent] fatal:", err);
  process.exit(1);
});
`;
}

function makeReadme(
  dirName: string,
  agentId: string,
  network: string,
  packageId: string
): string {
  const webBase =
    network === "testnet"
      ? "https://memtrace-web.vercel.app"
      : "https://memtrace-web.vercel.app";

  return `# ${dirName}

A MemTrace-instrumented AI agent. Every observation and decision is hash-chained into a verifiable Walrus blob anchored on Sui.

## Quickstart (5 minutes)

### 1. Install dependencies

\`\`\`bash
npm install --ignore-scripts
\`\`\`

### 2. Fund your Sui wallet

Get testnet SUI from the faucet:

- Visit: https://faucet.sui.io
- Or run: \`sui client faucet\`

Your active address: run \`sui client active-address\` to see it.

### 3. Copy and fill the env file

\`\`\`bash
cp .env.example .env
# .env already has MEMTRACE_PACKAGE_ID and Walrus URLs filled in
# TRACE_ANCHOR_ID and TRACE_CAP_ID are set by step 4
\`\`\`

### 4. Create on-chain anchor

\`\`\`bash
npm run build && npm run init
\`\`\`

This calls \`memtrace::trace::create\` on Sui ${network} and writes
\`TRACE_ANCHOR_ID\` + \`TRACE_CAP_ID\` into your \`.env\`.

### 5. Run the agent

\`\`\`bash
npm start
\`\`\`

Press **Ctrl+C** to stop. The agent performs a final checkpoint before exiting.

### 6. Watch the replay

Once you have an anchor ID in \`.env\`, open:

\`\`\`
${webBase}/?anchor=<TRACE_ANCHOR_ID>
\`\`\`

You will see the full trace timeline with cryptographic verification.

## Add the MCP server (Claude Desktop / Claude Code)

Add to your MCP config (\`~/.claude/mcp.json\` or Claude Desktop settings):

\`\`\`json
{
  "mcpServers": {
    "memtrace": {
      "command": "npx",
      "args": ["-y", "@memtrace/mcp"],
      "env": {
        "MEMTRACE_PACKAGE_ID": "${packageId}",
        "TRACE_ANCHOR_ID": "<your-anchor-id>",
        "TRACE_CAP_ID": "<your-cap-id>",
        "SUI_NETWORK": "${network}"
      }
    }
  }
}
\`\`\`

Then ask Claude: "Show me the last 10 entries in my trace" or "Verify my trace".

## How it works

- **Hash chain**: each entry has a \`blake2b-256\` hash of its canonical JSON chained to the previous entry's hash.
- **Walrus blobs**: on checkpoint, the JSONL segment is published to Walrus (content-addressed, persistent).
- **Sui anchor**: the blob ID and root hash are anchored in a \`TraceAnchor\` object on Sui, making them tamper-evident.
- **Resume**: on restart, the agent reads the last anchor state and continues from where it left off.

Agent ID: \`${agentId}\`
Network: \`${network}\`
Package: \`${packageId}\`
`;
}

// ─── main scaffolder ─────────────────────────────────────────────────────────

async function scaffold(
  targetDir: string,
  agentId: string,
  network: "testnet" | "mainnet",
  initMode: boolean
): Promise<void> {
  const abs = resolve(process.cwd(), targetDir);
  const dirName = basename(abs);

  console.log(`[create] scaffolding ${abs}`);

  if (existsSync(abs)) {
    console.error(`[create] directory already exists: ${abs}`);
    process.exit(1);
  }

  mkdirSync(join(abs, "src"), { recursive: true });

  // Determine @memtrace/core dep string.
  // If running inside the repo (dev), use file: path. Otherwise use semver.
  const isInsideRepo = existsSync(CORE_SDK_PATH);
  const coreDep = isInsideRepo
    ? `file:${CORE_SDK_PATH}`
    : "^0.1.0";
  if (isInsideRepo) {
    console.error(
      `[create] note: @memtrace/core resolved as a local file dependency (${CORE_SDK_PATH}). ` +
        `Scaffolds copied to another machine need the npm-published package instead.`
    );
  } else {
    console.error(
      "[create] note: @memtrace/core@^0.1.0 is not yet published to npm. " +
        "Until it is, clone https://github.com/<repo>/memtrace and point package.json at file:<clone>/sdk."
    );
  }

  // Write files
  writeFileSync(join(abs, "package.json"), makePackageJson(dirName, coreDep), "utf-8");
  writeFileSync(join(abs, "tsconfig.json"), makeTsConfig(), "utf-8");
  writeFileSync(join(abs, ".env.example"), makeDotEnvExample(agentId, network), "utf-8");
  writeFileSync(join(abs, ".gitignore"), makeDotGitignore(), "utf-8");
  writeFileSync(join(abs, "src/agent.ts"), makeAgentTs(agentId), "utf-8");
  writeFileSync(join(abs, "src/init.ts"), makeInitTs(), "utf-8");
  writeFileSync(
    join(abs, "README.md"),
    makeReadme(dirName, agentId, network, PACKAGE_ID),
    "utf-8"
  );

  console.log(`[create] wrote:`);
  console.log(`  ${abs}/package.json`);
  console.log(`  ${abs}/tsconfig.json`);
  console.log(`  ${abs}/.env.example`);
  console.log(`  ${abs}/.gitignore`);
  console.log(`  ${abs}/README.md`);
  console.log(`  ${abs}/src/agent.ts`);
  console.log(`  ${abs}/src/init.ts`);
  console.log(``);

  // Write .env (copy of .env.example initially; will be patched if --init)
  const envContent = makeDotEnvExample(agentId, network);
  writeFileSync(join(abs, ".env"), envContent, "utf-8");

  if (initMode) {
    const ks = hasKeystore();
    if (!ks) {
      printNoKeystoreInstructions(abs, network);
      return;
    }

    console.log(`[create] --init: creating on-chain anchor...`);
    try {
      const result = await createAnchor(agentId, network, PACKAGE_ID);
      console.log(`[create] anchor: ${result.anchorId}`);
      console.log(`[create] cap:    ${result.capId}`);
      console.log(`[create] digest: ${result.digest}`);

      // Patch .env with real IDs
      let envFile = readFileSync(join(abs, ".env"), "utf-8");
      envFile = envFile.replace(/^TRACE_ANCHOR_ID=.*$/m, `TRACE_ANCHOR_ID=${result.anchorId}`);
      envFile = envFile.replace(/^TRACE_CAP_ID=.*$/m, `TRACE_CAP_ID=${result.capId}`);
      writeFileSync(join(abs, ".env"), envFile, "utf-8");
      console.log(`[create] wrote TRACE_ANCHOR_ID + TRACE_CAP_ID to ${abs}/.env`);
      printSuccess(abs, result.anchorId, network);
    } catch (err) {
      console.error(`[create] anchor creation failed:`, err);
      console.log(``);
      printNoKeystoreInstructions(abs, network);
    }
  } else {
    if (!hasKeystore()) {
      printNoKeystoreInstructions(abs, network);
    } else {
      printReadyInstructions(abs);
    }
  }
}

function printNoKeystoreInstructions(abs: string, network: string): void {
  console.log(`Next steps:`);
  console.log(``);
  console.log(`  1. Get testnet SUI:`);
  console.log(`       https://faucet.sui.io`);
  console.log(`       or: sui client faucet`);
  console.log(``);
  console.log(`  2. Install and init:`);
  console.log(`       cd ${abs}`);
  console.log(`       npm install --ignore-scripts`);
  console.log(`       cp .env.example .env`);
  console.log(`       npm run build && npm run init`);
  console.log(``);
  console.log(`  3. Run the agent:`);
  console.log(`       npm start`);
  console.log(``);
  console.log(`  4. Watch the replay:`);
  console.log(
    `       https://memtrace-web.vercel.app/?anchor=<TRACE_ANCHOR_ID>`
  );
  if (network === "testnet") {
    console.log(`       (fill TRACE_ANCHOR_ID from .env after init)`);
  }
}

function printReadyInstructions(abs: string): void {
  console.log(`Next steps:`);
  console.log(``);
  console.log(`  cd ${abs}`);
  console.log(`  npm install --ignore-scripts`);
  console.log(`  cp .env.example .env`);
  console.log(`  npm run build && npm run init`);
  console.log(`  npm start`);
}

function printSuccess(abs: string, anchorId: string, network: string): void {
  console.log(``);
  console.log(`Agent scaffolded and anchor created.`);
  console.log(``);
  console.log(`Next steps:`);
  console.log(``);
  console.log(`  cd ${abs}`);
  console.log(`  npm install --ignore-scripts`);
  console.log(`  npm run build && npm start`);
  console.log(``);
  console.log(`Watch the replay:`);
  console.log(
    `  https://memtrace-web.vercel.app/?anchor=${anchorId}`
  );
  console.log(``);
  console.log(`Add the MCP server (Claude Desktop / Claude Code):`);
  console.log(`  npx @memtrace/mcp  # see README.md for full config snippet`);
}

// ─── entry point ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv);

  // Determine target dir
  let targetDir = parsed.targetDir;
  if (!targetDir) {
    if (parsed.yes) {
      console.error("[create] --yes requires a target directory argument");
      process.exit(1);
    }
    targetDir = await prompt("Project directory name: ");
    if (!targetDir) {
      console.error("[create] directory name is required");
      process.exit(1);
    }
  }

  // Determine agent ID
  let agentId = parsed.agentId ?? basename(resolve(process.cwd(), targetDir));
  if (!parsed.agentId && !parsed.yes) {
    const answer = await prompt(`Agent ID [${agentId}]: `);
    if (answer) agentId = answer;
  }

  // Determine network
  let network: "testnet" | "mainnet" = parsed.network;
  if (!parsed.yes && !process.argv.includes("--network")) {
    const answer = await prompt(`Network [testnet]: `);
    if (answer === "mainnet") network = "mainnet";
  }

  await scaffold(targetDir, agentId, network, parsed.init);
}

// Guard: only run when executed as main script
const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main().catch((err) => {
    console.error("[create] fatal:", err);
    process.exit(1);
  });
}
