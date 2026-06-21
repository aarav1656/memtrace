# MemTrace

**Verifiable, persistent, portable memory for AI agents, built on Walrus.**

> Your agent remembers every decision it ever made, proves its history was never rewritten, and survives death.

MemTrace is a memory layer plus debugging toolchain for autonomous agents. Every decision an agent makes is appended to a tamper-evident, hash-chained JSONL log, published to Walrus, and anchored on Sui through a checkpoint object. A crashed or migrated agent resumes from its last checkpoint with full context. A developer inspects, diffs, verifies, and replays any agent's entire decision history with one CLI. Distilled facts flow into MemWal for semantic recall, so the agent does not just survive restarts, it gets smarter across sessions.

Think `git log` + `git fsck` + crash recovery, for agent memory.

## 2. Problem (verbatim track alignment)

Agents are stateless and fragmented, lose context across sessions, and cannot share knowledge across tools. The brief asks for:

1. Persistent data and file access using Walrus. **MemTrace: trace segments and checkpoints are Walrus blobs.**
2. Integrations and tooling that help developers adopt Walrus or MemWal in agentic systems. **MemTrace: TypeScript SDK, CLI, Vercel AI SDK adapter, MemWal integration.**
3. Long-running workflows with state over time (research, trading, monitoring). **MemTrace: flagship demo is a trading agent (Leash) running 24/7 with persistent decision logs.**
4. Multi-agent coordination. **MemTrace: agent handoff, a fresh agent on a different machine resumes another agent's trace.**
5. Developer tools to inspect, debug, and manage agent memory on Walrus. **MemTrace: `memtrace log / show / diff / verify / replay` and the web timeline.**

## 3. Users

### Persona A: agent operator (primary)
Maya runs a DeFi trading agent overnight (the Leash persona). Her agent dies at 3am from an RPC timeout. Today: it restarts blind, re-derives state from scratch, sometimes double-enters a position. With MemTrace: it resumes from the last checkpoint, knows its open position, its last nonce, what it tried and why, and continues. In the morning Maya scrubs the replay timeline like a flight recorder.

### Persona B: agent developer (tooling buyer)
Dev builds agents on the Vercel AI SDK or a custom loop. Debugging "why did my agent do X at step 412" today means grepping ephemeral stdout. With MemTrace: `memtrace show 412` prints the decision, its inputs, and its hash-chain proof; `memtrace diff session-3 session-4` shows where two runs diverged.

### Persona C: auditor / counterparty
Anyone holding the blob ID can fetch the trace from any Walrus aggregator and run `memtrace verify`, which recomputes the hash chain and compares the root against the on-chain anchor. No cooperation from the agent operator needed. This is the verifiability axis no centralized memory product (Mem0, Zep, LangMem) can offer.

## 4. Product surface

Five deliverables, one monorepo:

| # | Deliverable | Package | Description |
|---|-------------|---------|-------------|
| 1 | Move package | `move/` | `TraceAnchor` shared object, `TraceCap`, `checkpoint()` entry fn, events |
| 2 | TypeScript SDK | `sdk/` (`@memtrace/core`) | append, checkpoint, resume, verify, MemWal bridge |
| 3 | CLI | `cli/` (`memtrace`) | init, log, show, diff, verify, replay, resume, recall |
| 4 | Adapters | `adapters/` | `withMemTrace()` for Vercel AI SDK; Leash relay adapter |
| 5 | Web replay | `web/` | session timeline, scrubber, blob explorer links, live anchor state |

### 4.1 Trace data model (the core spec, everything depends on this)

A **trace** is an append-only sequence of **entries**. An entry:

```jsonc
{
  "seq": 412,                  // monotonic, gapless, starts at 0
  "ts": 1718064000123,         // unix ms
  "session": "s-7",            // increments on each process boot
  "kind": "decision",          // decision | observation | action | error | state | handoff | artifact
  "body": { ... },             // agent-defined payload, JSON
  "prev": "ab3f…",             // hex blake2b-256 hash of previous entry (32 bytes), genesis = 0x00*32
  "hash": "9c1e…"              // blake2b-256 over canonical-JSON(entry without `hash`)
}
```

Canonical JSON: sorted keys, no whitespace, UTF-8. The hash chain makes any retroactive edit detectable: change entry N and every hash from N forward breaks against the anchored root.

A **segment** is a JSONL file of entries `[from_seq .. to_seq]`, published as one Walrus blob. A **checkpoint** additionally embeds a compact `state` entry (agent-defined resume snapshot: open positions, cursors, strategy params) so resume does not require replaying the full history.

#### Semantic body conventions (UI renders these richly; hashing unchanged)

Agents SHOULD shape bodies as follows; unknown shapes degrade gracefully to raw JSON:

- `decision`: `{ action: string, reason: string, confidence?: number (0-1), inputs?: object, alternatives?: string[] }`
- `observation`: `{ source: string, data: object, summary?: string }`
- `action`: `{ action: string, target?: string, params?: object, result?: "ok"|"failed", detail?: string }`
- `error`: `{ message: string, scope?: string, recoverable?: boolean }`
- `state`: agent-defined resume snapshot (free-form)

#### Artifact kind body convention (ArtifactChain, ROADMAP-V2 item 6)

Entries with `"kind": "artifact"` record a Walrus blob that was either produced or consumed by this pipeline stage. The body schema:

```jsonc
{
  "role": "input",                   // "input" = consumed by this stage; "output" = produced
  "blobId": "tZXVx…",               // Walrus blob ID (base64url, RFC 4648 no padding)
  "contentHash": "2cf24d…",          // hex sha256 of blob bytes (64 chars, 32 bytes)
  "producedByAnchor": "0xabcd…",     // optional: anchor that produced this blob
  "producedBySeq": 5,                // optional: seq of the output artifact entry in that anchor
  "label": "sui-price-history"       // optional: human-readable name
}
```

Hash algorithm note: `contentHash` uses sha256 (not blake2b-256) because it is applied to arbitrary blob bytes rather than canonical entry JSON. The chain hash linking entries together remains blake2b-256 as frozen in the spec above. Adding the `artifact` kind to the `EntryKind` union is a TypeScript type change only and does NOT affect the chain hash computation; golden fixture vectors are unchanged.

`logArtifact(session, walrusCfg, opts)` in `@memtrace/core`:
- If `opts.bytes` is given: publishes bytes to Walrus, computes `contentHash` from those same bytes, appends the entry.
- If `opts.blobId` is given: fetches the blob from the Walrus aggregator and computes `contentHash` from the fetched bytes before appending. No unverified claims enter the trace.

`memtrace lineage [--anchor X]`:
- Walks the target anchor's artifact entries.
- For each `input` entry with `producedByAnchor`/`producedBySeq`, recursively fetches that anchor's trace and resolves the referenced output entry.
- Verified edge: `blobId` and `contentHash` match between producer and consumer.
- Broken edge: any mismatch, printed in red; exit 1.
- Prints an ASCII DAG of stage anchors as nodes and blob edges as arrows with hash-match status.
- `--json` emits the full graph object.

Honest claim: lineage verification proves blob identity across pipeline stages. It does NOT prove that the blob contents are semantically correct, complete, or that the agent made good decisions.

### 4.2 Move package (`memtrace::trace`)

```move
public struct TraceAnchor has key {
    id: UID,
    owner: address,
    agent_id: String,           // human label, e.g. "leash-relay-mainnet"
    entry_count: u64,           // floor: checkpoints may not anchor beyond reality backwards
    root_hash: vector<u8>,      // hash of latest entry covered by latest checkpoint
    latest_blob_id: String,     // Walrus blob id (u256 base36 string form)
    session_count: u64,
    created_ms: u64,
}

public struct TraceCap has key, store { id: UID, anchor_id: ID }
```

Entry functions:

- `create(agent_id, ctx)`: shares a `TraceAnchor`, transfers `TraceCap` to sender.
- `checkpoint(anchor, cap, blob_id, to_seq, root_hash, clock)`: asserts cap matches anchor, asserts `to_seq >= anchor.entry_count` (monotonic, no rewinds), updates anchor, emits `Checkpoint` event.
- `start_session(anchor, cap, clock)`: bumps `session_count`, emits `SessionStart`.

Events: `Checkpoint { anchor_id, blob_id, from_seq, to_seq, root_hash, session, ts }`, `SessionStart { anchor_id, session, ts }`.

Design rules carried over from the Leash audit discipline: no admin override anywhere, cap is the only write authority, all asserts have named error codes, negative tests for every abort path.

### 4.3 SDK (`@memtrace/core`)

```ts
const trace = await MemTrace.open({
  suiNetwork: "testnet",
  anchorId: "0x…",            // or create() for a new agent
  capId: "0x…",
  signer,                      // Ed25519Keypair for checkpoint txs
  walrus: { publisherUrl, aggregatorUrl, epochs: 5 },
  memwal: {                    // optional semantic layer
    key, accountId, namespace: "leash-maya",
  },
});

trace.append({ kind: "decision", body: {...} });   // sync, local buffer, hash-chained
await trace.checkpoint();                           // segment -> Walrus, anchor tx -> Sui
const resumed = await MemTrace.resume({ anchorId, aggregatorUrl });
// resumed.state    -> last `state` entry body
// resumed.tail(n)  -> last n entries
// resumed.verify() -> recompute chain vs on-chain root, throws on mismatch
await trace.remember("BTC range strategy loses money when funding flips negative");
const ctx = await trace.recall("what did I learn about funding rates?");
```

Behavior requirements:

- `append` never blocks the agent loop (in-memory buffer plus local JSONL spill file for crash safety between checkpoints).
- `checkpoint` is atomic from the caller's view: Walrus publish first, then anchor tx; if the anchor tx fails the segment is retried next cycle (idempotent, same `to_seq`).
- Auto-checkpoint timer (`intervalMs`, default 300_000) plus size trigger (default 500 entries).
- `resume` requires only public data: anchor object read plus aggregator fetch. No keys needed to read a plaintext trace; Seal-gated traces need the policy key (P1).
- MemWal bridge: `remember/recall` proxy to `@mysten-incubation/memwal` (`MemWal.create({ key, accountId, serverUrl?, namespace? })`, `rememberAndWait`, `recall({ query, limit, namespace, maxDistance })`). `analyze()` for fact extraction from raw decision text is P1.

### 4.4 CLI (`memtrace`)

| Command | Does |
|---------|------|
| `memtrace init --agent-id leash-1` | create anchor + cap on-chain, write `.memtrace.json` |
| `memtrace log [--anchor 0x..]` | git-log style: one line per entry, seq, ts, kind, summary |
| `memtrace show <seq>` | full entry, body pretty-printed, hash + prev shown |
| `memtrace verify` | fetch all segments, recompute chain, compare root vs anchor; exit 0/1 |
| `memtrace diff <sessionA> <sessionB>` | first divergent seq plus side-by-side entries |
| `memtrace replay [--speed 10x]` | terminal playback of the timeline |
| `memtrace resume` | print latest checkpoint state JSON (for shell-scripted agents) |
| `memtrace recall "<query>"` | MemWal semantic search within the agent namespace |
| `memtrace checkpoint --stdin` | append JSONL from stdin then checkpoint (language-agnostic escape hatch: any Python/Rust agent can integrate via pipe) |

JSON output mode (`--json`) on every command. The CLI is the demo for the developer-tooling judging axis; it must feel like git.

### 4.5 Adapters

**`withMemTrace(model, opts)`** (mirrors MemWal's `withMemWal` shape): wraps a Vercel AI SDK model; every generate call logs `observation` (prompt) and `decision` (completion) entries automatically. Recall-context injection (inject MemWal recall results as a system message before the prompt) arrives with the MemWal bridge (P1). This is the 10-minute integration story for any AI SDK app.

**Leash adapter** (`adapters/leash`): subscribes to the Leash relay cycle, maps each policy check, order, fill, and rejection to MemTrace entries. The Leash on-chain `ActivityLog.count` cross-references the MemTrace `seq`, two independent proof systems agreeing. This adapter is how the dual-track story stays honest: Leash submits to Agentic Web on its own merits, MemTrace submits to Walrus with Leash as its first production user.

### 4.6 Web replay (`web/`, Next.js, Vercel)

Single page, three panels:

1. **Anchor header:** agent id, entry count, session count, latest blob ID linking to the Walrus aggregator URL, root hash, link to Sui explorer object.
2. **Timeline scrubber:** horizontal session-segmented track; drag to any point; entries stream below; kind-colored (decision blue, action green, error red, handoff purple). Live mode tails the latest segment.
3. **Verify button:** runs chain verification in the browser, animates green checkmarks down the chain, red X with diff on tamper. Judges click this themselves.

No wallet needed to view (read-only public data). Wallet connect only for `create`/`checkpoint` demo actions.

## Advanced features (verified on testnet)

These features were built in competitive waves after analyzing rival Walrus-track entries. Every proof is independently verifiable on Sui testnet or a live Walrus aggregator.

| Feature | Proof |
|---------|-------|
| On-chain Walrus `end_epoch` + BLOB TTL telemetry | pkg v5 `0x26fb2c60`; `CheckpointTtl` event tx `8QKcNJYr`, `end_epoch=440` readable on-chain |
| Renewal-aware feeder (re-extends blobs before expiry) | live showcase feeder running 24/7; TTL dashboard panel shows current epoch vs `end_epoch` |
| On-chain forkable memory (fork + append-only rollback) | pkg v6 `0x80fc153b`; `ForkCreated` tx `DnAENVtd`, `Rollback` tx `ZykH9pnS`; feeders untouched by fork |
| Walrus Quilt batching (flag-gated, patch-id addressed) | real quilt `UK-47SWH`; 2 patches HTTP 200 payload-match; 97 passing tests (commit `3bf7cce`) |
| Connect-wallet register-agent + anchor-checkpoint | `register` tx `v9PAtPfL`, `anchor` tx `8RiojsmC`; Walrus blob `8IKkyzlB` owned by judge wallet |

Feeders that keep the "live usage" artifact alive run under nohup supervisors 24/7. The showcase anchor (`0x5bc237ff`) and Leash anchor (`0x378e5c48`) have been writing real decisions continuously since deployment.

## What's new (V4)

- **Semantic memory recall**: `memtrace recall "<query>"` makes the memory useful, not just tamper-evident. It embeds the query and every candidate trace entry, ranks by cosine similarity, and returns the top-k most relevant PAST memories across sessions and across agents, each with its on-chain anchor and verification status. The recall and showcase agents read the same embedding config from the environment, so setting `OPENROUTER_API_KEY` (or `MEMTRACE_EMBED_API_KEY`) automatically upgrades recall to a real OpenAI-compatible cloud provider, which sharpens ranking on terse numeric entries; with no key it falls back to a deterministic local embedding so recall runs with zero setup. Each result reports which backend produced its vectors. Verified live against the 24/7 showcase anchor (447 verified candidates, top hits are the volatility-driven band decisions; the cited run used the local backend).
- **Reputation-weighted memory trust**: recall blends semantic similarity with the producing agent's on-chain reputation (the same recomputable score the AgentRegistry leaderboard uses). Among equally-relevant memories, a higher-reputation source ranks first; the trust score is shown on every result. Tunable via `--trust-weight`.
- **Cross-agent federation, verified before consumption**: an agent can recall and build on another agent's memory only after independently re-verifying it. The demo (`scripts/federation-demo.mjs`) runs end to end on real Walrus and Sui: agent A writes memory, agent B recalls A's relevant memory by meaning, B re-fetches A's blob and confirms the recomputed root equals A's on-chain Checkpoint root (and proves it refuses a tampered copy), then B extends with a new memory that cites A's verified memory. Real digests recorded in `deployment.federation.json`.
- **Recall in the browser**: the web app has a Recall search box that runs the same semantic, reputation-weighted, verification-checked recall over the live trace data, entirely client-side.

## What's new (V3)

- **Seal-encrypted checkpoint, verifiable over ciphertext**: `memtrace checkpoint --seal` encrypts the segment with Seal, publishes the ciphertext to Walrus, and anchors a blake2b root computed over the ciphertext bytes. `memtrace verify` then confirms the on-chain commitment matches the stored ciphertext WITHOUT decrypting (integrity without disclosure). Verify-over-ciphertext and owner-decrypt are proven on dedicated demo anchors (see SEAL-STATUS.md; verified live on testnet, encrypted blob `DVFkoz7oNuspLMHR8Wz95j376o-RVm0YrJPv7mvakeM`, demo anchor `0x57da117c…`). The always-on 24/7 showcase anchor runs plaintext on purpose so its segments stay publicly inspectable for continuous demo-ability; the encryption path is exercised on the demo anchors, not the showcase stream.
- **Equal-seq blob-substitution guard** (`EEqualSeqSubstitution`): a TraceCap holder can no longer re-point the anchor at an arbitrary blob/root at the same seq without advancing the counter; equal-seq is now an idempotent retry only. Closed in the v3 package upgrade `0xf181d06a…` and proven on-chain (substitution aborts with code 3).
- **Honest, fully verifiable genesis**: the genesis checkpoint now uses real blake2b-256 hashes that recompute and match the on-chain root (anchor `0x26b33f0f…`), replacing an earlier record that pointed at a placeholder test fixture.
- **MemWal bridge on the live checkpoint path**: every checkpoint, including the 24/7 showcase anchor (not just the CLI), mirrors into Walrus Memory via the real `@mysten-incubation/memwal` client. With `MEMWAL_KEY` present the bridge activates, probes the live relayer health endpoint, and attempts a remember on each checkpoint; with a real `MEMWAL_ACCOUNT_ID` bound on the relayer's network the mirror lands, otherwise it logs an honest `MEMWAL_SKIPPED` reason on the live path instead of being absent or faking a success.

## What's new (V2)

- **AgentRegistry on-chain shared object** (Sui ERC-8004 analog): Move package now exports an `AgentRegistry` that lets agents opt-in to on-chain discovery. SDK, CLI, and web UI all integrated. Registry object `0x187b493a0345e701356fe77eb00f2a752f505d96a6b3ab31a8e67874bb1b78ef` deployed (commit 4c28119); registryPackageId `0xe5f1c042ecadc81f26009a07c6cc7627a593eb2674dc77988aa2de16e8072647` in deployment.json.
- **Dual-proof agreement display** (F5): Web dashboard now renders both observation (agent reads state) and decision (agent acts) proofs from leash-adapter anchor entries. Live at https://memtrace-sui.vercel.app (commit 3c88750).
- **Confidence-drift heat-map panel** (F6): Real-time decision confidence tracking with sparkline trend + per-session heat strip showing confidence decay over time. Deployed to prod (commit caf0e06).

Every decision an agent makes is appended to a tamper-evident, hash-chained JSONL log, published to Walrus, and anchored on Sui through a cap-gated checkpoint object. A crashed or migrated agent resumes from its last checkpoint with full context. Anyone with the anchor ID can verify the entire history without the operator's cooperation.

Think `git log` + `git fsck` + crash recovery, for agent memory.

Built for Sui Overflow 2026, Walrus track. First production user: Leash, a capped DeepBook trading agent (separate Overflow entry, Agentic Web track) whose every decision streams into a MemTrace anchor 24/7.

## Why the integrity guarantee is contract-enforced, not operator-promised

A Walrus-backed log that hash-chains entries off-chain (the design other agent-memory entries in this track use, e.g. a SHA-256 chain stored as a blob) has a gap: **the chain head lives off-chain, so the operator is the root of trust.** An operator can republish a mutated blob under a new blob id and point clients at it, with no on-chain record that the previous head ever existed or was replaced. There is nothing on-chain to contradict the swap. A verifier who only has the operator's "current" blob id can recompute the chain and it will pass, because they are verifying the operator's chosen version against itself.

MemTrace closes that gap at the contract level. The trace root is committed to a cap-gated `TraceAnchor` Move object whose update path enforces two invariants that an operator cannot bypass:

- **Monotonic, no-rewind (`ERewind`, abort code 1):** every checkpoint must present `to_seq >= entry_count`. History can only move forward. Truncating or rewinding the anchored log is rejected by the contract, not by a policy.
- **Equal-seq substitution guard (`EEqualSeqSubstitution`, abort code 3):** at the same sequence number, the anchor will only accept a checkpoint that is byte-identical to the one already recorded (an idempotent retry). Re-pointing the anchor at a *different* blob id or root hash without advancing `to_seq` aborts. An operator therefore cannot silently swap the stored blob for a mutated one: to change the data they must advance the counter, which leaves a permanent, ordered, on-chain Checkpoint event for the old root and the new one. The substitution is detectable forever.

The difference in one line: **an off-chain SHA-256 chain proves a blob is internally consistent with whatever head the operator currently serves; MemTrace proves the anchored head itself was never rewritten or substituted, because the Move contract refuses the substitution.** That is the property an off-chain chain cannot offer without deploying an equivalent on-chain anchor.

This is enforced by the contract, not by the operator's promise. Read the Move source yourself: [`move/sources/trace.move`](move/sources/trace.move) (`ERewind` at the rewind assert, `EEqualSeqSubstitution` at the equal-seq guard), with one negative test per abort code in [`move/tests/trace_tests.move`](move/tests/trace_tests.move) (`test_checkpoint_rejects_equal_seq_blob_substitution` and `test_checkpoint_rejects_equal_seq_root_substitution`). The guard ships in the live v3 package `0xf181d06a…` and is proven on real testnet, not just in unit tests:

- **The substitution attack aborts on-chain (reproducible):** on a dedicated anchor, checkpoint #1 commits `blob-GOOD` at seq 1 (tx `FnmKoUGRh1UYShUr6ZxWnjX5YU6rE3vjDjMypkHFLgkY`). An operator then tries to swap in `blob-EVIL` at the *same* seq 1 without advancing the counter: it aborts with **code 3 (`EEqualSeqSubstitution`)** in `trace::checkpoint` (attempted tx `EffPbofkvMWvqF2RgEq2AtpZapMwFvob1uu1uWnNVWAE`). Re-submitting the *identical* `blob-GOOD` at seq 1 succeeds (idempotent retry). So an operator literally cannot replace anchored data without advancing `to_seq` and leaving a permanent on-chain record. Full proof, including the throwaway anchor/cap ids, is in [`deployment.json`](deployment.json) under `substitutionGuardProof`. This is the exact attack an off-chain SHA-256 chain cannot stop.
- **Three independent live anchors**, written by three independent producers, all verifiable right now: the 24/7 **showcase** market-watch anchor `0x5bc237ff…`, the 24/7 **Leash** trading anchor `0x378e5c48…`, and a **pure-Python** LangGraph-surface anchor `0x2990e8a3…` (checkpoint tx `4wWPaUxMNdD38vS1KpfKfxc7WNjbHxf8GNVdifmac9Vw`, Walrus blob `6iEpXaZNkaFysTSqjsYQtgefqjMM7jfhizPioOwMD70`), whose on-chain root matched the locally recomputed root.
- **Verify over ciphertext, no decryption:** a Seal-encrypted checkpoint is verified against its on-chain root without ever decrypting the blob (demo anchor `0x57da117c…`, encrypted blob `DVFkoz7oNuspLMHR8Wz95j376o-RVm0YrJPv7mvakeM`). Integrity without disclosure.

## Live on Sui testnet

| What | Where |
|------|-------|
| Move package (latest, v3) | `0xf181d06a3e440db35a96c77269859f0ca3031c688a168da67c91ac45ef154ba7` |
| Move package (original id, for event queries) | `0xe5f1c042ecadc81f26009a07c6cc7627a593eb2674dc77988aa2de16e8072647` |
| Demo trace anchor | `0x493fd61378b0a0fd45bdbacaff5e08d7664467b82d65df2f6f6fe441f26b9b58` (800+ entries, 18 sessions) |
| Real genesis anchor | `0x26b33f0fc1337dac5919f3f9c47b3330c30a9fd4290da172063964462e751c54` (honest first checkpoint; every hash recomputes) |
| Leash agent anchor | `0x378e5c489a1bd87a18b59472d1a400c589dae06b5f863a018579f65d4ab6cb5a` (live trading decisions) |
| Latest trace blob | served by any Walrus aggregator, blob ID visible on the anchor object |
| Web replay timeline | https://memtrace-sui.vercel.app (read-only, verifies the chain in your browser) |

Package upgrade lineage: original `0xe5f1c042` -> v2 `0xb41d7db7` -> v3 `0xf181d06a`. Sui upgrades preserve the original module address, so emitted events keep the original type. Use the original id for event-type queries and the latest id for new Move calls.

## Verify a trace right now, zero setup

You do not need an account, a wallet, env vars, or the operator's permission:

```bash
git clone  && cd memtrace
pnpm install --ignore-scripts && pnpm -r build

node cli/dist/index.js verify \
  --anchor 0x493fd61378b0a0fd45bdbacaff5e08d7664467b82d65df2f6f6fe441f26b9b58 \
  --package 0xe5f1c042ecadc81f26009a07c6cc7627a593eb2674dc77988aa2de16e8072647
```

This fetches the latest segment from Walrus, recomputes the blake2b-256 hash chain entry by entry, and compares the root against the on-chain anchor. Tamper with one byte anywhere in the history and it fails, naming the exact entry.

## Give your coding agent verifiable memory (MCP, 2 minutes)

MemTrace ships an MCP server. One config line and Claude Code, Claude Desktop, or Cursor can read, verify, and write Walrus-backed agent memory as native tools:

```bash
pnpm -r build
claude mcp add memtrace -- node /path/to/memtrace/mcp/dist/index.js
```

Then ask your agent: "verify the trace at anchor 0x493f… and show me what the agent decided last session." Six tools: `memtrace_resume`, `memtrace_log`, `memtrace_show`, `memtrace_verify` (read-only, no keys needed), `memtrace_append`, `memtrace_checkpoint` (cap-gated). Full client config snippets in [mcp/](./mcp/).

## What is in the box

| Piece | Path | What it does |
|-------|------|--------------|
| Move package | `move/` | `TraceAnchor` shared object + `TraceCap`; `checkpoint()` enforces monotonic progress, no admin override exists |
| SDK | `sdk/` (`@memtrace/core`) | `append` (hash-chained, crash spill file), `checkpoint` (Walrus publish + anchor tx), `resume`, `verify` |
| CLI | `cli/` | `init log show verify resume replay diff checkpoint`, `--json` everywhere |
| MCP server | `mcp/` | verifiable memory tools for any MCP client (Claude Code, Cursor, Claude Desktop) |
| Adapters | `adapters/` | `withMemTrace()` for OpenRouter/OpenAI-compatible models; Leash event poller |
| Web replay | `web/` | read-only timeline with scrubber, live tail, in-browser chain verification |
| Demos | `demo/` | `kill-resume.sh` (survive SIGKILL), `kill-resume.sh --mid-checkpoint` (crash during the Walrus upload, anchor stays intact) |

## CLI quick reference

```bash
memtrace init --agent-id my-agent       # create anchor + cap on-chain
memtrace log                            # git-log style entry listing
memtrace show 412                       # one entry, body + hash + prev
memtrace verify                         # recompute chain vs on-chain root, exit 0/1
memtrace resume                         # latest checkpoint state as JSON
memtrace replay --speed 10x             # terminal playback
memtrace diff s-3 s-4                   # first divergent entry between two sessions
memtrace recall "why widen the alert band?"   # top-k relevant past memories, reputation-weighted, verified
echo '{"kind":"decision","body":{...}}' | memtrace checkpoint --stdin
```

Read-only commands work with just `--anchor` and `--package` flags. Write commands need the `TraceCap` and a funded signer in `.env`.

## How it works

```
agent loop ──append()──> hash chain buffer ──checkpoint()──> Walrus blob (JSONL segment)
                              │                                   │
                              │                          blob_id, root_hash
                              │                                   ▼
                         spill file                    Sui TraceAnchor (shared object)
                       (crash safety)                  cap-gated, monotonic, no admin path
                                                                  │
                                              resume() / verify() / web timeline / CLI
                                              (public reads, no keys needed)
```

- **Entry**: `{seq, ts, session, kind, body, prev, hash}` where `hash = blake2b-256(canonical JSON without hash)` and `prev` chains to the previous entry. Genesis prev is 32 zero bytes.
- **Checkpoint**: segment published to Walrus, then one Sui tx records `(blob_id, to_seq, root_hash)` on the anchor. The Move package rejects any rewind (`to_seq >= entry_count`) and, at equal seq, rejects any blob/root substitution (`EEqualSeqSubstitution`): an equal-seq call may only be an idempotent retry of the exact same checkpoint, never a swap to a different blob without advancing the counter.
- **Resume**: read anchor, fetch blob, verify chain, restore the last `state` entry. Works from any machine; memory is not tied to the host that died.
- **Crash mid-upload**: the anchor still points at the last successful checkpoint; the un-anchored tail sits in the spill file and is retried next cycle. Run `demo/kill-resume.sh --mid-checkpoint` to watch this happen live.

## Integrate your agent (4 lines)

```ts
import { MemTrace } from "@memtrace/core";

const trace = await MemTrace.open({ anchorId, capId, signer, walrus, suiNetwork: "testnet" });
trace.append({ kind: "decision", body: { action: "buy", qty: 0.1, reason: "..." } });
await trace.checkpoint();   // or let the interval scheduler do it
```

Or wrap a model call so prompts and completions log themselves:

```ts
import { withMemTrace } from "@memtrace/adapter-vercel-ai";
const model = withMemTrace({ model: "anthropic/claude-sonnet-4", apiKey }, { trace });
const out = await model.generate(messages);   // observation + decision entries appended
```

## Trust model, stated honestly

- **What is proven:** integrity and continuity. Once a checkpoint lands on-chain, no one (including the operator) can rewrite, reorder, or truncate the anchored history without `verify` failing.
- **What is not proven:** real-time completeness (an operator can delay or omit a checkpoint; the gap is visible as a missing range) and decision quality (MemTrace records what the agent did, not whether it was wise).
- The `TraceCap` is the only write authority. There is no admin function in the Move package.
- **Reputation is Sybil-resistant only when entry content is examined.** The on-chain reputation score is computed from observable activity (entry count, checkpoint count, session count, recency, chain-integrity of the latest segment). Those counts alone are gameable: an operator can cheaply inflate them by anchoring many trivial entries. What is not cheap to fake is meaningful, verifiable content under that history, which is exactly why every recall result ships its source anchor, blob, and verification status so a consumer can inspect the actual entries rather than trust the score in isolation. Treat the reputation number as a ranking prior over verified memory, not as a standalone proof of trustworthiness.

## Non-goals

- Not a managed vector database. Semantic recall runs over the verified trace data itself (no separate store): it embeds candidate entries on the fly and ranks them by similarity blended with on-chain reputation. The optional MemWal bridge mirrors checkpoints into Walrus Memory when a MemWal account is configured; the recall feature is independent of it and needs no external service.
- Not an agent framework. MemTrace instruments agents you build with anything.
- Not a decision-quality oracle. See trust model.

## Development

```bash
pnpm install --ignore-scripts
pnpm -r build && pnpm -r test          # all packages, unit tests
pnpm e2e:roundtrip                      # live testnet: append, checkpoint, SIGKILL, resume, verify
pnpm e2e:tamper                         # live testnet: mutated entry must fail verify naming the seq
bash demo/kill-resume.sh                # the on-camera demo
cd move && sui move test                # 9 Move tests, negative test per abort code
```

Known external-service quirks live in [KNOWN-RPC-ISSUES.md](./KNOWN-RPC-ISSUES.md). Architecture and full spec in [PRD.md](./PRD.md).
