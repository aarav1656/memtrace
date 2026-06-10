#!/usr/bin/env node
/**
 * Create a new TraceAnchor for the Leash adapter.
 * Records IDs in deployment.json under leashAdapter.
 * Run from the memtrace/ root: node scripts/create-leash-anchor.mjs
 */
import { readFileSync, writeFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SUI_CLOCK = "0x6";

// Import from compiled SDK dist
const { loadMemTraceEnv } = await import(join(__dirname, "../sdk/dist/load-env.js"));
const { makeSuiClient } = await import(join(__dirname, "../sdk/dist/anchor.js"));

// Load env using the SDK's load-env
const env = loadMemTraceEnv();
const { signer, packageId, network } = env;
const suiClient = makeSuiClient(network);

console.log("[create-leash-anchor] signer address:", signer.getPublicKey().toSuiAddress());
console.log("[create-leash-anchor] package:", packageId);
console.log("[create-leash-anchor] network:", network);

// Dynamic import Transaction from the root node_modules
const { Transaction } = await import(
  join(__dirname, "../node_modules/.pnpm/@mysten+sui@1.45.2_typescript@5.9.3/node_modules/@mysten/sui/dist/esm/transactions/index.js")
);

// Create the anchor - requires agent_id (String), clock (&Clock), ctx (&mut TxContext)
console.log("[create-leash-anchor] creating TraceAnchor for leash-adapter-testnet...");
const tx = new Transaction();
tx.moveCall({
  target: `${packageId}::trace::create`,
  arguments: [
    tx.pure.string("leash-adapter-testnet"),
    tx.object(SUI_CLOCK),
  ],
});

const result = await suiClient.signAndExecuteTransaction({
  signer,
  transaction: tx,
  options: { showEffects: true, showObjectChanges: true },
});

if (result.effects?.status?.status !== "success") {
  console.error("[create-leash-anchor] tx failed:", JSON.stringify(result.effects?.status, null, 2));
  throw new Error(`create tx failed: ${JSON.stringify(result.effects?.status)}`);
}
console.log(`[create-leash-anchor] tx digest: ${result.digest}`);

// Extract created objects from objectChanges
const changes = result.objectChanges ?? [];
let anchorId = null;
let capId = null;

for (const change of changes) {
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
  console.log("[create-leash-anchor] objectChanges:", JSON.stringify(changes, null, 2));
  throw new Error("[create-leash-anchor] could not extract anchorId or capId from objectChanges");
}

console.log(`[create-leash-anchor] anchorId: ${anchorId}`);
console.log(`[create-leash-anchor] capId: ${capId}`);

// Update deployment.json
const deployPath = join(__dirname, "../deployment.json");
const deployment = JSON.parse(readFileSync(deployPath, "utf-8"));
deployment.leashAdapter = {
  anchorId,
  capId,
  createDigest: result.digest,
  agentId: "leash-adapter-testnet",
  createdAt: new Date().toISOString(),
};
writeFileSync(deployPath, JSON.stringify(deployment, null, 2), "utf-8");
console.log("[create-leash-anchor] deployment.json updated.");

// Print env vars to add to .env
console.log("\n--- Add these to .env ---");
console.log(`LEASH_ADAPTER_ANCHOR_ID=${anchorId}`);
console.log(`LEASH_ADAPTER_CAP_ID=${capId}`);
console.log("--- end ---");
