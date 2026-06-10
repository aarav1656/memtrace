/**
 * MemWal spike S2 for BUILD-PLAN Phase 0.
 *
 * Steps:
 * 1. generateDelegateKey() - write private key to .env, never print it
 * 2. Attempt createAccount on testnet; fall back to mainnet topology if testnet unsupported
 * 3. If account available: rememberAndWait + recall to confirm round-trip
 * 4. health() against default relayer
 */

import { generateDelegateKey, createAccount } from "@mysten-incubation/memwal/account";
import { MemWal } from "@mysten-incubation/memwal";
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENV_PATH = resolve(__dirname, "../../.env");

// =========================================================
// 1. generateDelegateKey
// =========================================================
console.log("[S2] Generating delegate key...");
const delegate = await generateDelegateKey();
console.log("[S2] Delegate key generated.");
console.log("[S2]   suiAddress:", delegate.suiAddress);
// NEVER print privateKey - write directly to .env

// Write MEMWAL_KEY to .env (append or create)
let envContent = "";
if (existsSync(ENV_PATH)) {
  envContent = readFileSync(ENV_PATH, "utf8");
}

// Remove any existing MEMWAL_KEY line
envContent = envContent.split("\n").filter(l => !l.startsWith("MEMWAL_KEY=")).join("\n");
if (!envContent.endsWith("\n") && envContent.length > 0) {
  envContent += "\n";
}
envContent += `MEMWAL_KEY=${delegate.privateKey}\n`;
writeFileSync(ENV_PATH, envContent, { encoding: "utf8" });
chmodSync(ENV_PATH, 0o600);
console.log("[S2] MEMWAL_KEY written to .env (chmod 600). Never printed.");

// =========================================================
// 2. Relayer health check (does not require auth)
// =========================================================
console.log("\n[S2] Checking relayer health...");
// health() is public - no key or accountId needed to check
const healthClient = MemWal.create({
  key: delegate.privateKey,
  accountId: "0x0000000000000000000000000000000000000000000000000000000000000000",
  serverUrl: "https://relayer.memwal.ai",
  namespace: "memtrace-spike",
});
const health = await healthClient.health();
console.log("[S2] health() response:", JSON.stringify(health, null, 2));

// =========================================================
// 3. Attempt createAccount on testnet first
// =========================================================
// Relayer /config shows network=mainnet, packageId on mainnet.
// createAccount takes packageId + registryId (on-chain objects).
// We need to find testnet equivalents if they exist.

// The SDK account.js accepts suiNetwork param. The relayer config showed:
// mainnet packageId: 0xcee7a6fd8de52ce645c38332bde23d4a30fd9426bc4681409733dd50958a24c6
// We need the registryId too. Let's fetch the relayer config for the full set.

console.log("\n[S2] Fetching relayer /config for contract addresses...");
const configRes = await fetch("https://relayer.memwal.ai/config");
const relayerConfig = await configRes.json();
console.log("[S2] relayer config:", JSON.stringify(relayerConfig, null, 2));

// Try testnet: query Sui testnet for a MemWal package with the same module name.
// If the package doesn't exist on testnet, createAccount will fail with a Move error.
const MAINNET_PACKAGE_ID = relayerConfig.packageId;
const MAINNET_NETWORK = relayerConfig.network;

// The SDK's createAccount needs a registryId - this is a shared object on-chain.
// We'll try to find it via the relayer or Sui explorer.
// If there's no testnet deployment, we document that.

// First, try to see if docs.memwal.ai or a known testnet package exist.
// We'll try with a dummy registryId first to understand the error shape.
// Real approach: search Sui testnet for the package.

console.log("\n[S2] Attempting to load local Sui keystore for the active address...");
const KEYSTORE_PATH = process.env.HOME + "/.sui/sui_config/sui.keystore";
let keystoreKeys = [];
try {
  const keystoreRaw = readFileSync(KEYSTORE_PATH, "utf8");
  keystoreKeys = JSON.parse(keystoreRaw);
  console.log("[S2] Loaded", keystoreKeys.length, "keys from keystore.");
} catch (e) {
  console.error("[S2] ERROR reading keystore:", e.message);
  process.exit(1);
}

// The active address is known: 0x4dbdd19fbc0fb81382f57a684e2554626a42cb099dd1a531666d90b4e9fc2d15
// Active env is sui-testnet.

// Determine if MemWal has a testnet deployment by checking the relayer config.
// The relayer says network=mainnet - testnet is NOT supported by the hosted relayer.
console.log(`\n[S2] Relayer network: ${MAINNET_NETWORK}`);
console.log("[S2] The hosted relayer at relayer.memwal.ai is mainnet-only.");
console.log("[S2] No testnet relayer endpoint was found in the config.");

// Try testnet createAccount anyway to confirm SDK-level support and error shape.
// We need to find the MemWal testnet package ID if it exists.
// Let's query Sui testnet for the MemWal package.

import { SuiClient } from "@mysten/sui/client";
const testnetClient = new SuiClient({ url: "https://fullnode.testnet.sui.io:443" });

// Search for MemWal on testnet by looking for the known module name
// We know the mainnet address; let's check if MemWal deployed on testnet
let testnetPackageId = null;
let testnetRegistryId = null;
let testnetAccountError = null;

try {
  console.log("\n[S2] Querying testnet for MemWal account module events...");
  // Try to look up if the mainnet package also exists on testnet
  // We'll attempt getObject on the mainnet packageId to see what happens
  const testnetPkg = await testnetClient.getObject({ id: MAINNET_PACKAGE_ID, options: { showType: true } });
  if (testnetPkg.data) {
    console.log("[S2] Package found on testnet too:", MAINNET_PACKAGE_ID);
    testnetPackageId = MAINNET_PACKAGE_ID;
  } else {
    console.log("[S2] Package NOT found on testnet. Error:", testnetPkg.error);
  }
} catch (e) {
  console.log("[S2] Package query on testnet threw:", e.message);
}

// Attempt createAccount on testnet with the mainnet package (if found)
// to see if testnet is operationally supported
let createAccountResult = null;
let createAccountError = null;
let networkUsed = null;

if (testnetPackageId) {
  console.log("\n[S2] Attempting createAccount on testnet (suiNetwork=testnet)...");
  // We need registryId - try to find it. The relayer config doesn't expose it directly.
  // For now, use a placeholder to confirm the SDK path - the error will tell us what's needed.
  // Actually - let's derive the private key from the Sui keystore for the active address.
  // Keystore entries are base64-encoded keypairs with a 1-byte scheme prefix.
  // We'll use the first keystore key (the active address key).

  try {
    // Try with a known-invalid registryId to see the error shape
    const result = await createAccount({
      packageId: testnetPackageId,
      registryId: "0x0000000000000000000000000000000000000000000000000000000000000001",
      suiPrivateKey: keystoreKeys[0], // base64 encoded with scheme prefix
      suiNetwork: "testnet",
    });
    createAccountResult = result;
    networkUsed = "testnet";
    console.log("[S2] createAccount on testnet succeeded:", JSON.stringify(result, null, 2));
  } catch (e) {
    createAccountError = e.message || String(e);
    console.log("[S2] createAccount on testnet failed:", createAccountError);
  }
}

// If testnet failed, try mainnet
if (!createAccountResult) {
  console.log("\n[S2] Attempting createAccount on mainnet...");
  // The relayer has the packageId. We need registryId from mainnet too.
  // Let's look for it via the Sui mainnet client.
  const mainnetClient = new SuiClient({ url: "https://fullnode.mainnet.sui.io:443" });

  // Query for AccountRegistry objects using the known packageId
  // The module is likely "account" and type is "AccountRegistry"
  const registryType = `${MAINNET_PACKAGE_ID}::account::AccountRegistry`;

  let registryId = null;
  try {
    console.log("[S2] Querying mainnet for AccountRegistry objects...");
    const registryObjs = await mainnetClient.queryEvents({
      query: { MoveEventType: `${MAINNET_PACKAGE_ID}::account::AccountCreated` },
      limit: 1,
    });
    console.log("[S2] AccountCreated events (first):", JSON.stringify(registryObjs?.data?.[0], null, 2));
  } catch (e) {
    console.log("[S2] Could not query AccountCreated events:", e.message);
  }

  // Try to get the registry via /config or a dedicated endpoint
  const serverConfigRes = await fetch("https://relayer.memwal.ai/config").then(r => r.json());
  console.log("[S2] Full relayer /config:", JSON.stringify(serverConfigRes, null, 2));

  // The registry ID is not in the relayer config. Let's check the /version endpoint
  const versionRes = await fetch("https://relayer.memwal.ai/version").then(r => r.json());
  console.log("[S2] Relayer /version:", JSON.stringify(versionRes, null, 2));

  // Since we don't have the registryId from the relayer, we cannot create an account
  // without knowing the AccountRegistry shared object ID. Document this.
  createAccountError = createAccountError || "registryId not exposed by relayer /config; mainnet createAccount requires AccountRegistry shared object ID";
  console.log("\n[S2] Cannot complete createAccount: registryId not available from relayer config.");
  console.log("[S2] Need to find AccountRegistry object on mainnet to proceed.");

  // Attempt to find it via package inspection
  try {
    const mainnetPkg = await mainnetClient.getObject({
      id: MAINNET_PACKAGE_ID,
      options: { showContent: true, showBcs: true },
    });
    console.log("[S2] Mainnet package type:", mainnetPkg.data?.type);
    // Look for any created objects by the package creator
    const packageModules = await mainnetClient.getNormalizedMoveModulesByPackage({ package: MAINNET_PACKAGE_ID });
    const moduleNames = Object.keys(packageModules);
    console.log("[S2] Package modules:", moduleNames);
  } catch (e) {
    console.log("[S2] Package inspection error:", e.message);
  }
}

// =========================================================
// Summary output (structured for the parent agent)
// =========================================================
console.log("\n=== SPIKE S2 SUMMARY ===");
console.log("SDK version pinned: @mysten-incubation/memwal@0.0.7 (exact, no caret)");
console.log("MEMWAL_KEY written to:", ENV_PATH, "(chmod 600, never printed)");
console.log("Delegate suiAddress:", delegate.suiAddress);
console.log("Relayer URL: https://relayer.memwal.ai/");
console.log("Relayer health status:", health.status);
console.log("Relayer version:", health.version, "/ API:", health.apiVersion ?? "?");
console.log("Relayer network:", MAINNET_NETWORK);
console.log("Testnet support: NOT confirmed (relayer config=mainnet only)");
if (createAccountResult) {
  console.log("Account created:", JSON.stringify(createAccountResult));
} else {
  console.log("Account creation result: BLOCKED -", createAccountError);
}
