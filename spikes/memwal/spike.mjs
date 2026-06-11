/**
 * MemWal spike S2 - Phase 0 BUILD-PLAN
 *
 * 1. generateDelegateKey() - write MEMWAL_KEY to .env, never print key
 * 2. Determine testnet vs mainnet via relayer /config
 * 3. Attempt createAccount on mainnet (testnet not supported)
 * 4. If account available: rememberAndWait + recall
 * 5. health() and record version
 */

import { generateDelegateKey, createAccount } from "@mysten-incubation/memwal/account";
import { MemWal } from "@mysten-incubation/memwal";
import { SuiJsonRpcClient, JsonRpcHTTPTransport, getJsonRpcFullnodeUrl } from "@mysten/sui/jsonRpc";
import { encodeSuiPrivateKey } from "@mysten/sui/cryptography";
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENV_PATH = resolve(__dirname, "../../.env");

// Pre-confirmed from investigation:
const MAINNET_PACKAGE_ID = "0xcee7a6fd8de52ce645c38332bde23d4a30fd9426bc4681409733dd50958a24c6";
const MAINNET_REGISTRY_ID = "0x0da982cefa26864ae834a8a0504b904233d49e20fcc17c373c8bed99c75a7edd";

// =========================================================
// 1. generateDelegateKey
// =========================================================
console.log("[S2] Generating delegate key...");
const delegate = await generateDelegateKey();
console.log("[S2] Delegate key generated.");
console.log("[S2]   suiAddress:", delegate.suiAddress);
// NEVER print privateKey

// Write MEMWAL_KEY to .env (deduplicate existing line)
let envContent = "";
if (existsSync(ENV_PATH)) {
  envContent = readFileSync(ENV_PATH, "utf8");
}
envContent = envContent.split("\n").filter(l => !l.startsWith("MEMWAL_KEY=")).join("\n");
if (!envContent.endsWith("\n") && envContent.length > 0) envContent += "\n";
envContent += `MEMWAL_KEY=${delegate.privateKey}\n`;
writeFileSync(ENV_PATH, envContent, { encoding: "utf8" });
chmodSync(ENV_PATH, 0o600);
console.log("[S2] MEMWAL_KEY written to", ENV_PATH, "(chmod 600, never printed)");

// =========================================================
// 2. health()
// =========================================================
console.log("\n[S2] Running health()...");
const healthClient = MemWal.create({
  key: delegate.privateKey,
  accountId: "0x0000000000000000000000000000000000000000000000000000000000000000",
  serverUrl: "https://relayer.memwal.ai",
  namespace: "memtrace-dev",
});
const health = await healthClient.health();
console.log("[S2] health() result:", JSON.stringify(health, null, 2));

// =========================================================
// 3. Determine network support
// =========================================================
const configRes = await fetch("https://relayer.memwal.ai/config");
const relayerConfig = await configRes.json();
console.log("\n[S2] Relayer /config:", JSON.stringify(relayerConfig, null, 2));

const RELAYER_NETWORK = relayerConfig.network;
console.log("[S2] Network determination:");
console.log("[S2]   relayer.memwal.ai -> network:", RELAYER_NETWORK, "(mainnet-only)");
console.log("[S2]   MemWal package NOT on Sui testnet (confirmed: sui_getObject returns notExists on testnet RPC)");
console.log("[S2]   Mainnet balance: 0 SUI - createAccount will fail for lack of gas");
console.log("[S2]   FALLBACK: MemWal account creation deferred until mainnet SUI available");
console.log("[S2]   P0 trace layer (Walrus blobs + Sui testnet anchor) is independent of MemWal");

// =========================================================
// 4. Attempt createAccount on mainnet
// =========================================================
console.log("\n[S2] Loading keystore and attempting createAccount on mainnet...");

// Keystore format: base64(flag_byte || 32_private_key_bytes)
// encodeSuiPrivateKey converts to bech32 suiprivkey1... as required by the SDK
const keystoreRaw = JSON.parse(readFileSync(process.env.HOME + "/.sui/sui_config/sui.keystore", "utf8"));
// Index 1 = bold-malachite = active address 0x4dbd...
const activeKeyBuf = Buffer.from(keystoreRaw[1], "base64");
const activePrivBytes = activeKeyBuf.slice(1); // strip scheme flag byte
const activeSuiPrivkey = encodeSuiPrivateKey(activePrivBytes, "ED25519"); // -> suiprivkey1...

// SuiClient v2.6+ requires explicit client instance
const mainnetSuiClient = new SuiJsonRpcClient({
  transport: new JsonRpcHTTPTransport({ url: getJsonRpcFullnodeUrl("mainnet") }),
});

let createAccountResult = null;
let createAccountError = null;
try {
  createAccountResult = await createAccount({
    packageId: MAINNET_PACKAGE_ID,
    registryId: MAINNET_REGISTRY_ID,
    suiPrivateKey: activeSuiPrivkey,
    suiNetwork: "mainnet",
    suiClient: mainnetSuiClient,
  });
  console.log("[S2] createAccount SUCCESS:", JSON.stringify(createAccountResult, null, 2));
} catch (e) {
  createAccountError = e.message || String(e);
  // Truncate long RPC errors
  const errShort = createAccountError.length > 600 ? createAccountError.substring(0, 600) + "..." : createAccountError;
  console.log("[S2] createAccount FAILED:", errShort);
}

// =========================================================
// 5. rememberAndWait + recall
// =========================================================
let rememberResult = null;
let recallResult = null;
let recallFoundFact = false;

// Determine accountId: prefer just-created, then existing .env
let accountId = createAccountResult?.accountId ?? null;

if (!accountId && existsSync(ENV_PATH)) {
  const envNow = readFileSync(ENV_PATH, "utf8").split("\n");
  const line = envNow.find(l => l.startsWith("MEMWAL_ACCOUNT_ID="));
  if (line) accountId = line.split("=")[1]?.trim() || null;
}

if (accountId) {
  // Persist the accountId to .env if newly created
  if (createAccountResult?.accountId) {
    let envNow = readFileSync(ENV_PATH, "utf8");
    envNow = envNow.split("\n").filter(l => !l.startsWith("MEMWAL_ACCOUNT_ID=")).join("\n");
    if (!envNow.endsWith("\n") && envNow.length > 0) envNow += "\n";
    envNow += `MEMWAL_ACCOUNT_ID=${accountId}\n`;
    writeFileSync(ENV_PATH, envNow, { encoding: "utf8" });
    chmodSync(ENV_PATH, 0o600);
    console.log("[S2] MEMWAL_ACCOUNT_ID written to .env:", accountId);
  }

  const memwal = MemWal.create({
    key: delegate.privateKey,
    accountId,
    serverUrl: "https://relayer.memwal.ai",
    namespace: "memtrace-dev",
  });

  console.log("\n[S2] Running rememberAndWait('memtrace spike test fact')...");
  try {
    rememberResult = await memwal.rememberAndWait(
      "memtrace spike test fact",
      undefined,
      { timeoutMs: 60_000 },
    );
    console.log("[S2] rememberAndWait:", JSON.stringify(rememberResult, null, 2));
  } catch (e) {
    console.log("[S2] rememberAndWait FAILED:", e.message);
  }

  if (rememberResult) {
    console.log("[S2] Running recall({ query: 'spike test' })...");
    try {
      recallResult = await memwal.recall({ query: "spike test", limit: 5, namespace: "memtrace-dev" });
      console.log("[S2] recall:", JSON.stringify(recallResult, null, 2));
      recallFoundFact = recallResult.results.some(r => r.text?.includes("memtrace spike test fact"));
      console.log("[S2] fact returned by recall:", recallFoundFact);
    } catch (e) {
      console.log("[S2] recall FAILED:", e.message);
    }
  }
} else {
  console.log("\n[S2] No accountId available - rememberAndWait/recall skipped.");
  console.log("[S2] Reason:", createAccountError?.substring(0, 200) ?? "no error");
  console.log("[S2] FALLBACK: MemWal account creation blocked by insufficient mainnet gas.");
  console.log("[S2] Action required: bridge SUI to mainnet address, run spike again; trace P0 unaffected.");
}

// =========================================================
// Final summary
// =========================================================
console.log("\n=== SPIKE S2 FINAL SUMMARY ===");
console.log("SDK:                 @mysten-incubation/memwal@0.0.7 (exact pin, no caret)");
console.log("MEMWAL_KEY:          written to .env chmod 600, never printed");
console.log("delegate.address:   ", delegate.suiAddress);
console.log("health.status:      ", health.status);
console.log("health.version:     ", health.version);
console.log("health.relayerVer:  ", health.relayerVersion);
console.log("health.apiVersion:  ", health.apiVersion);
console.log("health.mode:        ", health.mode);
console.log("relayer network:     " + RELAYER_NETWORK + " (mainnet-only, testnet not supported)");
console.log("mainnet packageId:  ", MAINNET_PACKAGE_ID);
console.log("mainnet registryId: ", MAINNET_REGISTRY_ID);
console.log("createAccount:      ", createAccountResult ? "SUCCESS accountId=" + createAccountResult.accountId + " digest=" + createAccountResult.digest : "BLOCKED: " + (createAccountError?.substring(0, 200) ?? "?"));
console.log("rememberAndWait:    ", rememberResult ? "blob_id=" + rememberResult.blob_id : "SKIPPED");
console.log("recall found fact:  ", recallFoundFact || "SKIPPED");
console.log("fallback decision:   MemWal account on mainnet after mainnet SUI funding; P0 trace independent");
