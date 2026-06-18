/**
 * Cross-language verifier: fetch a Python-published MemTrace blob with the
 * TypeScript SDK and run the SDK's own verifyChain over it. If this passes, the
 * Python adapter's output is fully interoperable with the JS ecosystem.
 *
 *   node examples/verify-from-ts.mjs <blobId> [expectedRootHash]
 */
import { walrusFetchText, verifyChain } from "../../../sdk/dist/index.js";

const WALRUS = {
  publisherUrl: "https://publisher.walrus-testnet.walrus.space",
  aggregatorUrl: "https://aggregator.walrus-testnet.walrus.space",
  epochs: 1,
};

const blobId = process.argv[2];
const expectedRoot = process.argv[3];
if (!blobId) {
  console.error("usage: node verify-from-ts.mjs <blobId> [expectedRootHash]");
  process.exit(2);
}

const text = await walrusFetchText(WALRUS, blobId);
const entries = text
  .split("\n")
  .filter((l) => l.trim().length > 0)
  .map((l) => JSON.parse(l));

const res = verifyChain(entries);
console.log(`TS SDK fetched ${entries.length} entries from blob ${blobId}`);
console.log("TS verifyChain:", res.ok ? "PASS" : `FAIL (${res.reason})`);

let rootOk = true;
if (expectedRoot) {
  const actual = entries[entries.length - 1].hash;
  rootOk = actual === expectedRoot;
  console.log("root match (Python rootHash == TS tail hash):", rootOk ? "PASS" : `FAIL ${actual}`);
}

if (!res.ok || !rootOk) process.exit(1);
console.log("\nCROSS-LANGUAGE VERIFY PASSED — Python wrote it, TypeScript verified it.");
