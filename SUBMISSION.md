# MemTrace

**Verifiable agent memory. Every decision an AI agent makes is hash-chained, stored on Walrus, and anchored on Sui where the chain itself rejects tampering.**

- Live app: https://memtrace-sui.vercel.app
- Agent Leaderboard: https://memtrace-sui.vercel.app/agents
- Track: Walrus (Verifiable Data Platform for AI)
- Package (v3): `0xf181d06a3e440db35a96c77269859f0ca3031c688a168da67c91ac45ef154ba7`
- Network: Sui testnet

## Advanced features (verified on testnet)

| Feature | Proof |
|---------|-------|
| On-chain Walrus `end_epoch` + BLOB TTL telemetry | pkg v5 `0x26fb2c60`; `CheckpointTtl` event tx `8QKcNJYr`, `end_epoch=440` |
| Renewal-aware feeder (extends blobs before expiry) | live showcase anchor `0x5bc237ff` running 24/7 with TTL dashboard panel |
| On-chain forkable memory (fork + append-only rollback) | pkg v6 `0x80fc153b`; `ForkCreated` tx `DnAENVtd`, `Rollback` tx `ZykH9pnS` |
| Walrus Quilt batching (flag-gated, patch-id addressed) | quilt `UK-47SWH`; 2 patches HTTP 200 payload-match; 97 tests (commit `3bf7cce`) |
| Connect-wallet register-agent + anchor-checkpoint | `register` tx `v9PAtPfL`, `anchor` tx `8RiojsmC`; blob `8IKkyzlB` judge-owned |

## 60-second judge demo

1. Open https://memtrace-sui.vercel.app. The hero shows the live count of decisions logged (9,200+ and climbing) by a 24/7 autonomous agent, with the on-chain anchor and the resolvable Walrus blob linked. Click any entry, then open the Replay panel: the browser recomputes every blake2b-256 hash and matches the chain against the on-chain root. Toggle Tamper: mutate one byte and the chain rejects it in-browser.
2. Click `agents` in the nav. This is the open Agent Leaderboard. Two anchors are VERIFIED (`sui-market-watch`, `leash-adapter-testnet`), one is LISTED (`py-anchored-demo`). Every score is recomputed from on-chain facts: entry count, checkpoints, sessions, recency, chain integrity. Nothing self-reported can inflate it.
3. The leaderboard is permissionless. Any Walrus-track agent joins with one line: `registry::register_anchor(registry, anchor_id, label, clock)`. Tusk3D and Mnemo have no anchor concept, so there is nothing to register or recompute.

## Verified on-chain proof

| Property | Proof (Sui testnet) |
|---|---|
| Substitution guard (`EEqualSeqSubstitution`, abort code 3) | tx `EffPbofkvMWvqF2RgEq2AtpZapMwFvob1uu1uWnNVWAE` — re-pointing an anchor at a different blob/root at the same seq aborts; idempotent retry of the same blob succeeds |
| `register_anchor` permissionless leaderboard join | `sui-market-watch` `2K1gLGtg7ju6AkQSnEWvBJy62k5Sjw8UdoM1LBnzRrpS`, `leash-adapter-testnet` `ATe3x9YvjxQ8oRVbpytRjAEgDNUojKAShNremYhttEDR`, `py-anchored-demo` `CYs7jqmGm85tGEfQPpxxX4xVLW4uX5jRompjnCFBuiig` |
| Two distinct codebases share one registry | showcase anchor `72eNwQAM2r5iL6mM74Ep2nZ6xjqtmsbtfZZ258WBvv1h`, Leash adapter anchor `6EPiD68YWMS126PFJMZAX2oNJyyvk9RsmdytPb2gbLD4` |
| Seal-encrypted checkpoint verified over ciphertext | tx `3vohi96rswqTXijAptLxz4bQroZ6nodMJL1viNwAVz3n`, blob `DVFkoz7oNuspLMHR8Wz95j376o-RVm0YrJPv7mvakeM` |
| Pure-Python anchor (`pip install` path, RFC 8032 Ed25519, no SDK) | anchor tx `4wWPaUxMNdD38vS1KpfKfxc7WNjbHxf8GNVdifmac9Vw` |

Registry object: `0x187b493a0345e701356fe77eb00f2a752f505d96a6b3ab31a8e67874bb1b78ef`

## Why we win

We beat **TuskPoint** because MemTrace has the only on-chain substitution guard in the Walrus field (`EEqualSeqSubstitution`, abort code 3, proven at `EffPbofk`). TuskPoint is weak because it has no Move contract at all: an operator can republish a mutated blob under a new id with zero on-chain record of the swap. An off-chain SHA-256 chain cannot stop the exact attack our Move `checkpoint` aborts.

We beat **Tusk3D** because its hero Walrus blob is a declared placeholder (`placeholder000000000000000000000000000000abcd` in `LedeHero.tsx`) that silently falls back to a bundled local GLB, and its track fit is a 3D NFT marketplace, not agent memory. Tusk3D is weak because the one number a judge clicks to prove "real Walrus" points at a non-existent blob. MemTrace's LATEST CID resolves to a live blob from a 24/7 feeder.

We beat **Mnemo** because it is a single-wallet, unbounded-`vector` memory vault with no Seal, no federation, and a gas trap on read. MemTrace has a federation demo, a live Seal checkpoint, and a multi-anchor shared registry. Mnemo is weak because the "multi-agent context sharing" rubric item is not addressed at all.

## What makes this Sui-meaningful

The `register_anchor` primitive turns MemTrace into an ecosystem object, not a single-project store. Because the registry is a Sui shared object and `register_anchor` is a permissionless entry, two distinct deployers already share the same on-chain registry and the chain recomputes every track record from owned `TraceAnchor` state. This is only possible because Sui's object model lets independent agents mutate one shared registry while their per-agent anchors and `TraceCap` capabilities stay sovereign. The monotonic-seq substitution guard is enforced inside the same Move `checkpoint` call, so verifiable memory is a property of the chain, not of any operator.
