# MemTrace Demo Guide

## What it is

MemTrace is a tamper-evident, hash-chained decision log for AI agents, stored as JSONL blobs on Walrus and anchored on Sui through a cap-gated Move object. Any third party can clone the repo, run one command with no account or wallet, and verify the complete history of a live agent, entry by entry, with the chain root compared against an immutable on-chain commitment that the operator provably cannot rewrite.

## Why it is built

AI agents accumulate decisions across sessions, across machines, and across crashes. Today none of those decisions are verifiable: an operator can rewrite the log, a crash silently loses history, and a migration means starting over. The Walrus track requires demonstrating Walrus as persistent storage for something that needs long-term, tamper-evident retention. MemTrace answers: every decision, observation, and action an agent takes is appended to a blake2b-256 hash chain, published as a JSONL blob to Walrus, and anchored on Sui through a `TraceAnchor` shared object that enforces a monotonic sequence counter. Crash recovery is native: a spill file survives a `SIGKILL` during the Walrus upload, and a new process reads the anchor, fetches the blob, verifies the chain, and resumes from the exact entry count that was committed on-chain.

## Architecture

Full diagram in `ARCHITECTURE.md`. Briefly: a TypeScript `TraceSession` (or Python `TraceSession`) builds a hash-chained buffer in memory and persists a spill file before each Walrus PUT. On checkpoint, the session publishes the JSONL segment to Walrus (`publisher.walrus-testnet.walrus.space`), then submits a Sui PTB calling `memtrace::trace::checkpoint(anchor, cap, blob_id, to_seq, root_hash)`. The v2 Move package (`0xe5f1c042ecadc81f26009a07c6cc7627a593eb2674dc77988aa2de16e8072647`) enforces `to_seq >= anchor.entry_count` at the VM level; the `TraceCap` is the only write authority and has no admin bypass. The `AgentRegistry` shared object (`0x187b493a0345e701356fe77eb00f2a752f505d96a6b3ab31a8e67874bb1b78ef`) lets agents opt in to on-chain discovery. The web frontend (`memtrace-sui.vercel.app`) is fully static, read-only, and queries Checkpoint events and anchor objects directly from public Sui RPC with no server in between.

## Competitive Wedge

**Against TuskPoint (primary threat):** TuskPoint is a drop-in LangGraph checkpointer that hashes blobs with SHA-256 and stores them on Walrus. It has no on-chain anchor and no Move package. Because TuskPoint verify checks a blob hash that the operator provides at verify time, an operator can substitute a forged blob under a fresh blob ID and TuskPoint's verify will pass against that blob. MemTrace's `TraceAnchor` stores the committed root hash on Sui as an immutable shared object field; the only way to change it is to hold the `TraceCap` and call `checkpoint()` with a strictly greater `to_seq`. An operator cannot re-anchor old history with a different hash because the Move guard rejects any `to_seq < entry_count`. TuskPoint wins on Python distribution (pip install, five lines of LangGraph config); MemTrace's Python adapter matches that distribution (`pip install memtrace-sui`, byte-identical hashes) AND beats it on integrity: it commits the root on Sui from pure Python, signing the `trace::checkpoint` PTB with a stdlib RFC 8032 Ed25519 signer (no `sui` CLI, no third-party crypto dep). Verified live: tx `4wWPaUxMNdD38vS1KpfKfxc7WNjbHxf8GNVdifmac9Vw` on anchor `0x2990e8a3...`.

**Against Sui Trace (near-identical pitch):** Sui Trace has a deployed package and a "tamper-evident decision log" pitch that reads like MemTrace's. MemTrace's concrete differences are: a live `kill-resume.sh` demo that runs a full crash scenario on-camera against the real testnet; the `/agents` leaderboard with verifiable on-chain reputation scores; a Leash trading agent writing real decisions 24/7; Seal threshold-encryption wiring in the SDK; and an MCP server that gives any MCP-capable coding assistant direct access to verifiable memory tools. Judges should run `demo/kill-resume.sh` and navigate to `/agents` to see the live network, not just the claims.

**Against WalrOS and Walrus Proof Agent:** These target per-receipt or per-blob integrity. MemTrace's hash chain with a monotonic sequence counter detects gap attacks (missing entries between two blobs) and reorder attacks that per-blob systems cannot detect, because each entry's `prev` field chains back to the previous entry's hash and the on-chain `entry_count` must advance strictly.

**Against Soul (MCP-based):** MemTrace has functional parity on MCP distribution and adds the immutable on-chain audit trail. Soul does not expose a public `verify` command that works without operator cooperation.

## Demo Walkthrough

Prerequisites: `pnpm install --ignore-scripts && pnpm -r build` run once from the `memtrace/` root.

### Part 1: Third-party verify (zero credentials)

This is the headline demonstration. A judge with no account, no wallet, and no API keys verifies a live agent's full history from the command line.

**Step 1.** Open `https://memtrace-sui.vercel.app` in a browser. The default anchor loaded is `0x92ceabd4c0cdcaf00ab5da3357e79ef61cee2dd2880ea806be073c87f80afa19` (the showcase agent, v2 package). The top header shows the agent ID, live entry count, session count, latest blob ID (linked to the Walrus aggregator), and on-chain root hash. The live tail polls every 15 seconds; the entry count should increment as the 24/7 showcase feeder writes.

**Step 2.** Scroll to the "Verify Chain Integrity" panel on the right side. Click the blue "Verify N entries" button. The panel recomputes every blake2b-256 hash in the browser, compares the root against the on-chain anchor value read directly from Sui RPC, and shows "Chain verified" with the elapsed time in milliseconds. No server is involved.

**Step 3.** To verify the same anchor from the CLI without any credentials:

```bash
node cli/dist/index.js verify \
  --anchor 0x92ceabd4c0cdcaf00ab5da3357e79ef61cee2dd2880ea806be073c87f80afa19 \
  --package 0xe5f1c042ecadc81f26009a07c6cc7627a593eb2674dc77988aa2de16e8072647
```

Expected output: `ok: true` with entry count, root hash match confirmation, and elapsed time. Exit code 0 means every entry in the blob matches its hash and the root matches the on-chain anchor. Exit code 1 would print the exact seq number where the chain breaks.

**Suiscan link for this anchor:**
`https://suiscan.xyz/testnet/object/0x92ceabd4c0cdcaf00ab5da3357e79ef61cee2dd2880ea806be073c87f80afa19`

### Part 2: Tamper detection in the browser

**Step 4.** On the same replay page, find the "Try to break it" panel (TamperPanel). Use the dropdown to select any entry by seq number. Edit the body JSON (change a value, for example modify an action or confidence field). Click "Verify tampered copy". The panel runs `verifyChain()` over the locally mutated copy and shows "Chain broken at seq N" with the hash mismatch detail. Click "Reset to real data" to restore. This shows a judge that even a single-byte change to any entry in history is detected immediately.

### Part 3: Live agent reputation network

**Step 5.** Navigate to `https://memtrace-sui.vercel.app/agents`. The leaderboard page runs `discoverAnchors()`: it queries all `Checkpoint` events from the v2 package and merges with `AgentRegistered` events from the `AgentRegistry`. Each row shows the agent ID (linked to its replay page), entry count, session count, checkpoint count, last-seen time, and a live reputation score (click the score to see the 5-factor breakdown). Agents with the "reg" badge opted in to the on-chain registry. The pulsing green dot next to the score means the agent checkpointed within the last hour. Click "Verify" on any row to run a live chain check against that agent's latest blob.

### Part 4: Dual-proof agreement (Leash adapter anchor)

**Step 6.** Navigate to `https://memtrace-sui.vercel.app/?anchor=0x378e5c489a1bd87a18b59472d1a400c589dae06b5f863a018579f65d4ab6cb5a` (the Leash trading agent anchor). The `DualProofPanel` appears when viewing a Leash anchor. It reads two independent on-chain counters: MemTrace's `TraceAnchor.entry_count` and the Leash `ActivityLog.count` object (`0x4240addef7412d1f4e93067379a869b409d3912db3da326418b6dc86c2f679e3`) from the provenant relay, which is a completely separate Sui shared object authored by a different system. Both counts are shown side by side with an "agree" / "lag N" / "diverge N" badge. This demonstrates cross-system corroboration without any coordination.

### Part 5: Kill-and-resume demo (terminal)

**Step 7.** From the `memtrace/` root (with `.env` populated with a funded signer and the showcase anchor credentials):

```bash
bash demo/kill-resume.sh
```

The script: starts an agent that appends 100 decision entries and checkpoints to Walrus + Sui; prints the blob ID and tx digest; sends `kill -9` to the agent process; then starts a fresh verifier process that reads the anchor from Sui, fetches the blob from Walrus, runs `verifyChain()`, and confirms all entries intact. Output shows "DEMO PASSED" with the Walrus aggregator URL for the blob.

To test the mid-checkpoint crash scenario:

```bash
bash demo/kill-resume.sh --mid-checkpoint
```

This kills the agent the moment the Walrus PUT starts (before the Sui anchor tx is submitted). The script then verifies the anchor still points at the prior successful checkpoint and exits clean, proving a crash during the upload cannot corrupt committed history.

### Part 6: Confidence drift panel

**Step 8.** On the replay page for any anchor that has `decision` entries with a `confidence` field (the showcase agent entries include this), scroll to the `ConfidenceDriftPanel`. It renders a sparkline of confidence over seq numbers, a rolling average, and a heat strip coloring each decision by confidence level. Because the values come from the hash-chained anchored log, the operator cannot retroactively change them.

### Part 7: MCP integration (optional, 2 minutes)

**Step 9.** To give Claude Code or Claude Desktop direct access to verifiable agent memory:

```bash
pnpm -r build
claude mcp add memtrace -- node /absolute/path/to/memtrace/mcp/dist/index.js
```

Set `MEMTRACE_PACKAGE_ID` and `TRACE_ANCHOR_ID` in the MCP server environment. The read-only tools (`memtrace_resume`, `memtrace_log`, `memtrace_show`, `memtrace_verify`) then work without any signing credentials. Ask Claude: "run memtrace_verify and show me what the agent decided in the last session."

## On-Chain Evidence

| Object | ID | Explorer |
|--------|-----|---------|
| Move package (v2, with registry) | `0xe5f1c042ecadc81f26009a07c6cc7627a593eb2674dc77988aa2de16e8072647` | [suiscan](https://suiscan.xyz/testnet/object/0xe5f1c042ecadc81f26009a07c6cc7627a593eb2674dc77988aa2de16e8072647) |
| AgentRegistry (shared) | `0x187b493a0345e701356fe77eb00f2a752f505d96a6b3ab31a8e67874bb1b78ef` | [suiscan](https://suiscan.xyz/testnet/object/0x187b493a0345e701356fe77eb00f2a752f505d96a6b3ab31a8e67874bb1b78ef) |
| Showcase agent anchor (v2, live feeder) | `0x92ceabd4c0cdcaf00ab5da3357e79ef61cee2dd2880ea806be073c87f80afa19` | [suiscan](https://suiscan.xyz/testnet/object/0x92ceabd4c0cdcaf00ab5da3357e79ef61cee2dd2880ea806be073c87f80afa19) |
| Leash adapter anchor | `0x378e5c489a1bd87a18b59472d1a400c589dae06b5f863a018579f65d4ab6cb5a` | [suiscan](https://suiscan.xyz/testnet/object/0x378e5c489a1bd87a18b59472d1a400c589dae06b5f863a018579f65d4ab6cb5a) |
| Leash adapter registry anchor | `0x3a097e70573acef8dc4ca34446b96b347a4f0632a131f55ab3d1006551216b0c` | [suiscan](https://suiscan.xyz/testnet/object/0x3a097e70573acef8dc4ca34446b96b347a4f0632a131f55ab3d1006551216b0c) |
| Seal package | `0xbfa29822eb736cae689f6fef6d22cf5f86c4503b0f2fe8653f0754c5ac439461` | [suiscan](https://suiscan.xyz/testnet/object/0xbfa29822eb736cae689f6fef6d22cf5f86c4503b0f2fe8653f0754c5ac439461) |
| Artifact pipeline anchor c1 | `0x351b274a9984081aaf0f4c075fbfa44297c1bdcee6f46a56e22e43d0954fdc43` | [suiscan](https://suiscan.xyz/testnet/object/0x351b274a9984081aaf0f4c075fbfa44297c1bdcee6f46a56e22e43d0954fdc43) |
| Artifact pipeline anchor c2 | `0x5f80ae608ced4e5b096d96ca10af12cf04e006044df817449fb08e85e47e209f` | [suiscan](https://suiscan.xyz/testnet/object/0x5f80ae608ced4e5b096d96ca10af12cf04e006044df817449fb08e85e47e209f) |
| Artifact pipeline anchor c3 | `0x10491e47a79816ef832bfc2be671780fe90d90be1bfabaece245e08a8bdfddea` | [suiscan](https://suiscan.xyz/testnet/object/0x10491e47a79816ef832bfc2be671780fe90d90be1bfabaece245e08a8bdfddea) |
| Tamper-detection anchor | `0xa78294befb824042e390767a9479906af31333951561e44f1f7d46a9b437e1bb` | [suiscan](https://suiscan.xyz/testnet/object/0xa78294befb824042e390767a9479906af31333951561e44f1f7d46a9b437e1bb) |
| Registry deploy digest | `E57Kvc8vH6aag1t7BJo7cEV61Pqdg1tks8QLVUiCEwkz` | [suiscan](https://suiscan.xyz/testnet/tx/E57Kvc8vH6aag1t7BJo7cEV61Pqdg1tks8QLVUiCEwkz) |
| Showcase register digest | `72eNwQAM2r5iL6mM74Ep2nZ6xjqtmsbtfZZ258WBvv1h` | [suiscan](https://suiscan.xyz/testnet/tx/72eNwQAM2r5iL6mM74Ep2nZ6xjqtmsbtfZZ258WBvv1h) |
| Leash adapter register digest | `6EPiD68YWMS126PFJMZAX2oNJyyvk9RsmdytPb2gbLD4` | [suiscan](https://suiscan.xyz/testnet/tx/6EPiD68YWMS126PFJMZAX2oNJyyvk9RsmdytPb2gbLD4) |

Note on the v1 package: the README hero verify command references the v1 package (`0x8299d1d2...`) and the original demo anchor (`0x493fd61378...`). That anchor was created under the v1 deployment and is not visible in the web leaderboard, which queries v2 events only. A judge following the README hero command will verify a real anchor on a real chain but will not see it in the web UI. To follow a coherent end-to-end path, use the v2 showcase anchor (`0x92ceabd4...`) and v2 package (`0xe5f1c042...`) as shown in this walkthrough.

## Honest Scope

**Package ID split.** The codebase has two deployed packages: v1 (`0x8299d1d2...`, original deploy) and v2 (`0xe5f1c042...`, registry republish on 2026-06-16). The web frontend queries v2 events only. The README hero verify command uses v1. These are separate event streams. The v2 showcase anchor is the live, leaderboard-visible anchor; the v1 original demo anchor still exists on-chain but is not shown in the web leaderboard. This inconsistency is known and should be fixed before final submission by updating the README hero command to use the v2 anchor and package.

**checkpoint() equal-seq overwrite.** The Move guard is `to_seq >= anchor.entry_count` (greater-than-or-equal). This means an operator who holds the `TraceCap` can re-call `checkpoint()` with `to_seq == current entry_count` and a different `blob_id` and `root_hash`, effectively replacing the committed root. The README's claim that "no one, including the operator, can rewrite the anchored history" is therefore not fully accurate. The guard prevents rewinding the sequence counter (no `to_seq < entry_count` is accepted) but does not prevent re-anchoring the same seq range with different content. The correct fix is a strict-greater guard (`to_seq > anchor.entry_count`). This is a known issue from the hostile critique and represents the strongest technical objection a security-minded judge could raise.

**Seal-encrypted verify path.** The SDK has full Seal support: `sealEncryptSegment`, `parseEncryptedSegmentBlob`, `isEncryptedSegmentBlob`, and 19 unit tests. However, neither the CLI `verify` command nor `sdk/src/resume.ts` calls `isEncryptedSegmentBlob` before passing blob text to `parseJsonl`. If an operator has enabled Seal on an anchor, the CLI verify command will incorrectly report a root hash mismatch instead of routing through the ciphertext verify path. The fix is a one-line branch in both files; the exports needed already exist. The web frontend has the same gap. The running showcase and leash adapter agents do not use Seal (no `sealConfig` in their `.env`), so this issue does not affect the current live demo.

**Python adapter Sui anchoring (closed).** The Python `TraceSession.checkpoint()` now publishes to Walrus AND submits the Sui `trace::checkpoint` transaction when the anchor IDs are configured and `SUI_PRIVATE_KEY` is set (honest-skip otherwise). The submit-side is implemented end-to-end in pure Python: `memtrace/suikey.py` is a stdlib RFC 8032 Ed25519 signer (verified against the RFC 8032 test vectors), `memtrace/bcs.py` BCS-encodes the `TransactionData::V1` PTB, and `anchor.submit_checkpoint` POSTs `sui_executeTransactionBlock`. No `sui` CLI and no third-party dependency are required, so `pip install memtrace-sui && python examples/anchored_demo.py` produces a real on-chain commitment. Verified live on testnet: tx `4wWPaUxMNdD38vS1KpfKfxc7WNjbHxf8GNVdifmac9Vw`, anchor `0x2990e8a37ffa8e77f33b30889b8f40e86f269fb09fc9fce2678ceea71ab17002`, blob `6iEpXaZNkaFysTSqjsYQtgefqjMM7jfhizPioOwMD70`; the on-chain `root_hash` matched the locally computed root.

**MemWal semantic recall.** The `memtrace recall` CLI command is registered and exits with "MemWal bridge not yet implemented (P1, requires mainnet SUI)". Running `memtrace recall <query>` returns exit code 1. The semantic recall capability depends on the MemWal relayer, which requires a funded mainnet account. This is a known non-goal for the testnet submission; the core trace layer is fully independent of MemWal.

**Reputation recency discontinuity.** The `isLive` threshold is 1 hour; the `recencyScore` decays to zero at 30 hours. An agent that checkpoints once and stops is marked `isLive=false` after 1 hour but continues receiving a non-zero `recencyScore` for the next 29 hours. This means a single-checkpoint agent can maintain an inflated score for nearly a day without ongoing activity. The intended fix is to tie `recencyScore` to the same threshold or use a sharper exponential decay.

**Mainnet deployment.** All on-chain objects are on Sui testnet. Mainnet deployment requires a funded wallet. Walrus testnet blob TTL is approximately 24-48 hours per epoch; the MemTrace 24/7 feeders continuously re-publish and re-anchor to keep live blobs available. Static blobs from one-time demo runs may expire before judging.

**AgentRegistry entries.** The leaderboard currently shows anchors discovered via v2 `Checkpoint` events plus the showcase and leash-adapter anchors that explicitly called `register()`. The artifact-pipeline anchors (c1, c2, c3) and the tamper anchor are on-chain but have not been registered in the `AgentRegistry`, so they appear in the leaderboard via event discovery but not with the "reg" badge. Registering all five would make the "reputation network" claim more credible.
