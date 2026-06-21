/**
 * demo/research-agent.ts: 30-line example using withMemTrace with a real model call.
 *
 * This demonstrates the MemTrace Vercel AI SDK adapter (PRD 4.5 / BUILD-PLAN Phase 5).
 * It uses the existing MemTrace anchor and calls a real model via OpenRouter.
 *
 * Requirements:
 *   OPENROUTER_API_KEY must be set in .env. If unset, the script exits with a clear
 *   error message (per task spec: no stubs, no fake API keys, fail loudly).
 *
 * Run: node --experimental-vm-modules dist/research-agent.js
 * (Or via pnpm from the demo/ directory: pnpm build && node dist/research-agent.js)
 */

import { MemTrace } from "@memtrace/core";
import { withMemTrace } from "@memtrace/vercel-ai";
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import os from "os";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";

// ─── Load env ─────────────────────────────────────────────────────────────────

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

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  loadEnv();

  // Hard fail if OPENROUTER_API_KEY is missing (no stub, no fake key per rules)
  const apiKey = process.env["OPENROUTER_API_KEY"];
  if (!apiKey) {
    console.error(
      "[research-agent] FATAL: OPENROUTER_API_KEY is not set.\n" +
        "Add OPENROUTER_API_KEY=sk-or-v1-... to .env in the memtrace root\n" +
        "Get a key at https://openrouter.ai/keys (free tier available)"
    );
    process.exit(1);
  }

  // Load signer from keystore
  const keystorePath =
    process.env["SUI_KEYSTORE_PATH"] ??
    join(process.env["HOME"] ?? os.homedir(), ".sui/sui_config/sui.keystore");
  const keyIndex = Number(process.env["SUI_KEY_INDEX"] ?? "1");
  const keys: string[] = JSON.parse(readFileSync(keystorePath, "utf-8"));
  const keyBytes = Buffer.from(keys[keyIndex], "base64");
  const signer = Ed25519Keypair.fromSecretKey(keyBytes.slice(1));

  // Use the existing MemTrace anchor (or a dedicated research-agent anchor from env)
  const anchorId =
    process.env["RESEARCH_AGENT_ANCHOR_ID"] ??
    process.env["TRACE_ANCHOR_ID"] ??
    (() => {
      throw new Error("[research-agent] TRACE_ANCHOR_ID not set in .env");
    })();
  const capId =
    process.env["RESEARCH_AGENT_CAP_ID"] ??
    process.env["TRACE_CAP_ID"] ??
    (() => {
      throw new Error("[research-agent] TRACE_CAP_ID not set in .env");
    })();

  console.log("[research-agent] opening MemTrace session...");

  // Open a MemTrace session
  const trace = await MemTrace.open({
    suiNetwork: (process.env["SUI_NETWORK"] ?? "testnet") as
      | "testnet"
      | "mainnet",
    anchorId,
    capId,
    packageId:
      process.env["MEMTRACE_PACKAGE_ID"] ??
      (() => {
        throw new Error("[research-agent] MEMTRACE_PACKAGE_ID not set");
      })(),
    signer,
    walrus: {
      publisherUrl:
        process.env["WALRUS_PUBLISHER"] ??
        "https://publisher.walrus-testnet.walrus.space",
      aggregatorUrl:
        process.env["WALRUS_AGGREGATOR"] ??
        "https://aggregator.walrus-testnet.walrus.space",
      epochs: Number(process.env["WALRUS_EPOCHS"] ?? "15"),
    },
    startSession: false,
    intervalMs: 300_000,
  });

  // Wrap the model with MemTrace instrumentation (the 4-line integration)
  const model = withMemTrace(
    {
      model: "meta-llama/llama-3.3-70b-instruct",
      apiKey,
    },
    { trace }
  );

  // Run a research query
  const question =
    "In two sentences, what is the main advantage of Walrus over traditional IPFS for storing AI agent memory?";

  console.log(`[research-agent] asking: ${question}`);

  const result = await model.generate([
    {
      role: "system",
      content:
        "You are a concise researcher. Answer in exactly 2 sentences.",
    },
    { role: "user", content: question },
  ]);

  console.log("[research-agent] response:", result.text);
  console.log("[research-agent] model:", result.model);
  if (result.usage) {
    console.log(
      "[research-agent] tokens: prompt=%d completion=%d",
      result.usage.promptTokens,
      result.usage.completionTokens
    );
  }

  // Checkpoint: publish buffer to Walrus, anchor on Sui
  console.log("[research-agent] checkpointing trace...");
  const cp = await trace.checkpoint();
  if (cp) {
    console.log(`[research-agent] checkpoint done: blobId=${cp.blobId} digest=${cp.digest}`);
  } else {
    console.log("[research-agent] no new entries to checkpoint (buffer empty)");
  }

  console.log("[research-agent] done.");
}

main().catch((err) => {
  console.error("[research-agent] fatal:", err);
  process.exit(1);
});
