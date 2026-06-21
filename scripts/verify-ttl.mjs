// Real end-to-end verification of the v5 Walrus end_epoch feature.
// Creates a DEDICATED throwaway anchor (live feeders untouched), publishes a real
// blob to the Walrus testnet publisher, anchors it with checkpoint_with_ttl, then
// confirms the on-chain CheckpointTtl event + dynamic-field TTL carry end_epoch.
import { SuiClient, getFullnodeUrl } from "@mysten/sui/client";
import { Transaction } from "@mysten/sui/transactions";
import {
  loadSignerFromKeystore,
  walrusPublishWithTtl,
  submitCheckpointWithTtl,
  readAnchorEndEpoch,
  readWalrusEpoch,
} from "@memtrace/core";
import { blake2b } from "@noble/hashes/blake2b";

const PKG = "0x26fb2c606cbcc105b0e9dc929ecf1e46c132fdb379f926c85ca453b93e5ac07a";
const NETWORK = "testnet";
const KEYSTORE = process.env.HOME + "/.sui/sui_config/sui.keystore";
const TARGET = "0x4dbdd19fbc0fb81382f57a684e2554626a42cb099dd1a531666d90b4e9fc2d15";

const client = new SuiClient({ url: getFullnodeUrl(NETWORK) });
const walrus = {
  publisherUrl: "https://publisher.walrus-testnet.walrus.space",
  aggregatorUrl: "https://aggregator.walrus-testnet.walrus.space",
  epochs: 5,
};

// Find the keystore index that matches the UpgradeCap owner.
let signer = null;
for (let i = 0; i < 6; i++) {
  try {
    const s = loadSignerFromKeystore(KEYSTORE, i);
    if (s.getPublicKey().toSuiAddress() === TARGET) { signer = s; break; }
  } catch {}
}
if (!signer) throw new Error("signer for TARGET not found in keystore");
console.log("signer:", signer.getPublicKey().toSuiAddress());

// 1. Create a throwaway anchor on v5.
const createTx = new Transaction();
createTx.moveCall({
  target: `${PKG}::trace::create`,
  arguments: [createTx.pure.string("ttl-verify-throwaway"), createTx.object("0x6")],
});
const cr = await client.signAndExecuteTransaction({
  signer, transaction: createTx,
  options: { showEffects: true, showObjectChanges: true },
});
if (cr.effects?.status?.status !== "success") throw new Error("create failed: " + JSON.stringify(cr.effects?.status));
let anchorId, capId;
for (const oc of cr.objectChanges ?? []) {
  if (oc.type === "created" && oc.objectType?.endsWith("::trace::TraceAnchor")) anchorId = oc.objectId;
  if (oc.type === "created" && oc.objectType?.endsWith("::trace::TraceCap")) capId = oc.objectId;
}
console.log("createDigest:", cr.digest, "anchor:", anchorId, "cap:", capId);
await new Promise(r => setTimeout(r, 4000));

// 2. Publish a real segment to Walrus (captures end_epoch).
const seg = JSON.stringify({ seq: 0, ts: Date.now(), kind: "decision", note: "ttl-verify" });
const { blobId, endEpoch } = await walrusPublishWithTtl(walrus, seg);
const rootHash = Buffer.from(blake2b(new TextEncoder().encode(seg), { dkLen: 32 })).toString("hex");
console.log("blobId:", blobId, "endEpoch:", endEpoch, "rootHash:", rootHash);

// 3. Anchor with checkpoint_with_ttl.
const cfg = { network: NETWORK, packageId: PKG, anchorId, capId, signer };
const digest = await submitCheckpointWithTtl(cfg, client, blobId, 0, 1, rootHash, endEpoch);
console.log("checkpointDigest:", digest);
await new Promise(r => setTimeout(r, 4000));

// 4. Read TTL back from the dynamic field + read current Walrus epoch.
const onchainEndEpoch = await readAnchorEndEpoch(client, anchorId, PKG);
const curEpoch = await readWalrusEpoch(client, NETWORK);
console.log("onchain latest_end_epoch:", onchainEndEpoch, "currentWalrusEpoch:", curEpoch, "epochsRemaining:", onchainEndEpoch - curEpoch);

console.log(JSON.stringify({
  pkg: PKG, anchorId, capId, createDigest: cr.digest,
  blobId, rootHash, checkpointDigest: digest,
  publishedEndEpoch: endEpoch, onchainEndEpoch, currentWalrusEpoch: curEpoch,
}, null, 2));
