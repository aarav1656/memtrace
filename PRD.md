# MemTrace, Product Requirements Document

**Verifiable, persistent, portable memory for AI agents, built on Walrus.**

> Your agent remembers every decision it ever made, proves it, and survives death.

- **Track:** Sui Overflow 2026, Walrus track (Verifiable Data Platform for AI)
- **Status:** PRD v1, 2026-06-10
- **Deadline:** build window closes 2026-06-21; shortlist ~Jul 8; demo Jul 20-21
- **Relationship to Leash:** standalone product. The Leash trading agent is MemTrace's flagship customer, integrated through a thin adapter. Separate repo, separate README, separate submission. Cross-linked, never merged.

---

## 1. One-liner and thesis

MemTrace is a memory layer plus debugging toolchain for autonomous agents. Every decision an agent makes is appended to a tamper-evident, hash-chained JSONL log, published to Walrus, and anchored on Sui through a checkpoint object. A crashed or migrated agent resumes from its last checkpoint with full context. A developer inspects, diffs, verifies, and replays any agent's entire decision history with one CLI. Distilled facts flow into MemWal for semantic recall, so the agent does not just survive restarts, it gets smarter across sessions.

Think `git log` + `git fsck` + crash recovery, for agent memory.

## 2. Problem (verbatim track alignment)

The official Walrus brief states the problem directly: agents are stateless and fragmented, lose context across sessions, and cannot share knowledge across tools. The brief asks for:

1. Persistent data and file access using Walrus. **MemTrace: trace segments and checkpoints are Walrus blobs.**
2. Integrations and tooling that help developers adopt Walrus or MemWal in agentic systems. **MemTrace: TypeScript SDK, CLI, Vercel AI SDK adapter, MemWal integration.**
3. Long-running workflows with state over time (research, trading, monitoring). **MemTrace: flagship demo is a trading agent (Leash) running 24/7 with persistent decision logs.**
4. Multi-agent coordination. **MemTrace: agent handoff, a fresh agent on a different machine resumes another agent's trace.**
5. Developer tools to inspect, debug, and manage agent memory on Walrus. **MemTrace: `memtrace log / show / diff / verify / replay` and the web timeline.**

No 2025 Haulout winner shipped a MemWal product. Closest prior art (spectra) was single-session moderation. The lane is open.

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

## 5. Architecture

```
 AGENT PROCESS (any framework)
 ┌───────────────────────────────┐
 │ agent loop                    │
 │   │ append(entry)             │      WALRUS (testnet -> mainnet)
 │   ▼                           │      ┌─────────────────────────┐
 │ MemTrace SDK                  │      │ segment blobs (JSONL)   │
 │  - hash chain, buffer, spill  │─PUT─▶│ publisher /v1/blobs     │
 │  - checkpoint scheduler       │      │ aggregator /v1/blobs/id │◀─┐
 │  - MemWal bridge              │      └─────────────────────────┘  │
 └────────┬──────────────────────┘                                   │
          │ checkpoint tx                                            │
          ▼                                                          │
 SUI CHAIN                              MEMWAL RELAYER               │
 ┌─────────────────────────┐           ┌──────────────────────┐      │
 │ TraceAnchor (shared)    │           │ remember / recall    │      │
 │  entry_count, root_hash │           │ Seal + vector index  │      │
 │  latest_blob_id         │           └──────────────────────┘      │
 │ Checkpoint events       │                                         │
 └────────┬────────────────┘                                         │
          │ read (public)                                            │
          ▼                                                          │
 CONSUMERS                                                           │
 ┌──────────────────────────────────────────────────────────────────┤
 │ memtrace CLI (log/show/diff/verify/replay)                        │
 │ web replay timeline                                               │
 │ MemTrace.resume() in a fresh agent process (any machine)   ───────┘
 └──────────────────────────────────────────────────────────────────┘
```

### Trust model

- **Ground truth:** the on-chain `TraceAnchor` (entry_count, root_hash). Walrus holds the bytes; Sui holds the commitment.
- **Tamper evidence:** hash chain. Operator can omit a checkpoint (liveness gap) but cannot rewrite anchored history (monotonic `to_seq` assert plus chain verification).
- **Honest claim:** MemTrace proves log integrity and continuity, not that the agent's decisions were good or that the log is complete in real time. Say exactly this to judges; overclaiming is how projects die in front of auditor judges (lesson from the Provenant plan review).
- **Privacy (P1):** Seal allowlist policy encrypts segment bodies; owner plus designated auditor keys decrypt; hashes computed over ciphertext so verification works without decryption.

## 6. Verified external API ground truth (do not trust model memory)

| Surface | Verified fact | Source |
|---------|--------------|--------|
| MemWal SDK | `@mysten-incubation/memwal`; `MemWal.create({ key, accountId, serverUrl?, namespace? })`; default relayer `https://relayer.memory.walrus.xyz`; `rememberAndWait` returns `{ id, job_id, blob_id, owner, namespace }`; `recall({ query, limit?, topK?, namespace?, maxDistance? })` returns `{ results: [{ blob_id, text, distance }], total }`; `analyze`, `restore(namespace, limit?)`, `health()` | docs.wal.app API reference, fetched 2026-06-10 |
| MemWal accounts | `createAccount` (one MemWalAccount per Sui address), `generateDelegateKey`, `addDelegateKey`; `suiNetwork` defaults to `mainnet` (testnet support must be spiked Day 1) | same |
| MemWal AI adapter | `withMemWal` from `@mysten-incubation/memwal/ai` wraps Vercel AI SDK models; options `maxMemories=5`, `autoSave=true`, `minRelevance=0.3` | same |
| Walrus HTTP | publisher `PUT /v1/blobs?epochs=N` returns `blobId`; aggregator `GET /v1/blobs/<blobId>`; testnet publisher `https://publisher.walrus-testnet.walrus.space`, aggregator `https://aggregator.walrus-testnet.walrus.space` | walrus docs + existing Leash MEMTRACE.md plan |
| Walrus TS SDK | `@mysten/walrus` exists as alternative to raw HTTP; evaluate during Day 1 spike, prefer whichever needs less code for publish+read | sdk.mystenlabs.com typedoc |
| Sui | `@mysten/sui` Transaction building, event query by Move event type, shared object reads, all already proven in the Leash relay codebase | local `provenant/` repo |
| Hashing | blake2b-256 via `@noble/hashes/blake2b` in TS, `std::hash::blake2b256` in Move test code | noble docs, Sui framework |

Anything not in this table gets verified against live docs or local repo code before use. Update this table when verified.

## 7. Scope

### P0 (must ship, demo depends on it)
1. Move package: `TraceAnchor`, `TraceCap`, `checkpoint`, events, full negative-test suite, testnet deploy.
2. SDK: append (hash chain + spill file), checkpoint (Walrus publish + anchor tx), resume, verify.
3. CLI: `init`, `log`, `show`, `verify`, `resume`, `replay`, `--json` everywhere.
4. Leash adapter feeding a live testnet trace 24/7 from Day 4 onward (the recurring-usage artifact).
5. Web replay page with verify button, deployed on Vercel.
6. Kill-and-resume demo working end to end.

### P1 (strong differentiators, build after P0 green)
7. MemWal bridge: `remember/recall` in SDK plus `memtrace recall`; demo line "agent recalls a lesson from three sessions ago".
8. `withMemTrace()` Vercel AI SDK adapter plus a 30-line example agent (proves genericity beyond Leash).
9. `memtrace diff` between sessions.
10. Agent handoff demo: laptop agent dies, cloud agent resumes the same anchor (multi-agent coordination axis).
11. Mainnet deploy of Move package plus one mainnet trace (prize structure pays 100% upfront if mainnet by August).

### P2 (only if time remains)
12. Seal allowlist encryption of segments.
13. `analyze()` auto-fact-extraction from decision logs.
14. Claude Agent SDK / LangChain adapters.

### Non-goals (write these in the README so judges see deliberate scope)
- Not a vector database; semantic search delegates to MemWal.
- Not a guarantee of decision quality or real-time completeness; integrity and continuity only.
- Not an agent framework; MemTrace instruments agents others build.

## 8. Demo script (3 minutes)

Two windows: left web replay, right terminal plus Sui explorer.

- **0:00-0:30, stakes.** Leash agent live on testnet, trading under a SpendPolicy, every decision streaming into the MemTrace timeline. Point at the anchor: entry count, root hash, blob ID on Walrus.
- **0:30-1:15, the kill.** `kill -9` the agent on camera. Restart it. It prints `resumed from checkpoint: seq 1847, session 12 -> 13, open position restored`. The timeline shows the new session continuing the same trace. Say: "the agent just survived death with its memory intact, and that memory lives on Walrus, not on my disk."
- **1:15-2:00, the proof.** Click Verify in the browser: chain animates green against the on-chain root. Then the tamper cut: a pre-prepared copy of the trace with one entry edited, `memtrace verify` exits red showing exactly which seq broke. "Nobody can rewrite this agent's history, including me."
- **2:00-2:40, the recall.** Terminal: `memtrace recall "what happened last time funding flipped negative"`, MemWal returns the distilled lesson from a session three days prior. "It does not just remember, it learns across sessions."
- **2:40-3:00, the reach.** Show `withMemTrace()` wrapping a stock Vercel AI SDK agent in 4 lines. "Any agent, any framework, ten minutes to verifiable memory."

The judge takeaway sentence: **Leash proves an agent cannot exceed its authority; MemTrace proves its anchored history cannot be rewritten. Together they make autonomous agents accountable.**

## 9. Judging criteria mapping (handbook weights)

| Criterion | Evidence |
|-----------|----------|
| Product and UX | git-shaped CLI, one-click verify in browser, 4-line adapter integration |
| Real-world application | live trading agent (Leash) as first production user with 1000+ entries by submission; second example agent on Vercel AI SDK |
| Technical Sui integration | Move anchor object with cap-gated monotonic checkpoints; Walrus blobs; MemWal; events powering the timeline; mainnet deploy |
| Presentation and vision | flight-recorder narrative; "accountable agents" arc spanning two tracks |
| Real recurring usage | 24/7 trace from Day 4: timestamped checkpoints on-chain, public timeline URL judges can open unprompted |

## 10. Metrics targets by submission (Jun 21)

- 1,500+ trace entries across 10+ sessions on the Leash agent anchor
- 50+ on-chain Checkpoint transactions, testnet, plus 5+ on mainnet
- 3+ distinct agents traced (Leash, Vercel AI example, CLI stdin example)
- Verify passes in under 10 seconds for a 2,000-entry trace in-browser
- One external developer integration attempt recruited from Sui Discord (even one converts "demo" to "product")

## 11. Risks and mitigations

| # | Risk | Severity | Mitigation |
|---|------|----------|------------|
| 1 | MemWal beta breaks or testnet unsupported (`suiNetwork` defaults mainnet) | High | Day 1 spike. Fallbacks in order: run MemWal against mainnet account while trace stays testnet (they are independent layers); pin SDK version; if relayer down, P1 ships without recall and the P0 story still stands alone |
| 2 | Walrus testnet publisher flaky or rate-limited | High | Day 1 spike; retry with backoff; fallback publisher list; segments are idempotent re-publishable; document quirks in KNOWN-RPC-ISSUES.md |
| 3 | Walrus blob expiry (epochs) kills old segments before judging | Medium | epochs=15 minimum at publish; `memtrace extend` is trivial via re-publish; root hash on-chain survives regardless |
| 4 | Hash chain spec drift between TS and any future reader | Medium | canonical-JSON spec frozen in this PRD; golden-vector test file (`fixtures/chain-golden.jsonl`) checked in; verify CLI is the contract |
| 5 | "This is just logging" narrative | High | demo leads with resume-after-kill and tamper detection, not log viewing; the anchor object and monotonic assert are the on-chain teeth |
| 6 | Leash coupling makes judges read it as one project | High | separate repo and README; generic SDK demoed on a non-Leash agent; Leash referenced as "first user", same way MemWal references its own integrations |
| 7 | Checkpoint tx fees / gas griefing of timer | Low | checkpoint cadence 5 min default, owner-funded, ~50 tx/day testnet trivial |
| 8 | Two products, eleven days, one builder | High | Leash is already live and demo-proven; MemTrace P0 reuses the proven Leash relay Sui plumbing; BUILD-PLAN.md gates P1 behind P0 green by Day 5; the worst case (P0 only) is still a complete Walrus-track entry |

## 12. Milestones (build plan summary, full detail in BUILD-PLAN.md)

| Day(s) | Milestone | Gate |
|--------|-----------|------|
| Jun 10 | Spikes: Walrus publish/read round-trip, MemWal account + remember/recall, repo scaffold | both spikes green or fallback decided |
| Jun 11 | Move package complete with negative tests, testnet deploy | `sui move test` all pass, `checkpoint` tx live |
| Jun 12-13 | SDK core: chain, append, spill, checkpoint, resume, verify; golden vectors | kill-and-resume works in integration test |
| Jun 13 | Leash adapter live, 24/7 trace begins | checkpoints visible on explorer |
| Jun 14-15 | CLI complete; web replay deployed | external person can verify a trace from scratch |
| Jun 16 | P1: MemWal bridge + recall demo; `withMemTrace` example agent | recall returns cross-session lesson |
| Jun 17 | P1: diff, handoff demo; mainnet deploy | second machine resumes the trace |
| Jun 18 | Self-audit: rg sweep (no TODO/stub/mock), negative paths, KNOWN-RPC-ISSUES.md | clean audit |
| Jun 19 | Demo recording, README, submission docs, metrics screenshot | 3-min video done |
| Jun 20-21 | Buffer, polish, submit | submitted with mainnet IDs |

## 13. Open questions (resolve during Day 1 spikes, update this doc)

1. MemWal on Sui testnet: supported or mainnet-only? **Answer (S2 spike, re-confirmed 2026-06-11): Mainnet-only.** The hosted relayer at `relayer.memwal.ai` returns `network=mainnet` in its `/config` endpoint. The MemWal Move package is NOT deployed on Sui testnet (object query returns `notExists`). Account topology: `TraceAnchor` and Walrus blobs live on Sui testnet / Walrus testnet; MemWal account must be created on Sui mainnet. The two layers are independent: P0 does not depend on MemWal. `createAccount` call is ready (SDK call structure confirmed, packageId and registryId known) but blocked by 0 mainnet SUI on the active address. `generateDelegateKey()` succeeded; MEMWAL_KEY is in `.env` (chmod 600). Health check confirmed: relayer `status=ok`, `version=0.1.0`, `apiVersion=1.0.0`, `mode=production`, build commit `34aa39603e368cb3f81690d2645fd1946c02ac19`. Once mainnet is funded, run `node /Users/kamal/sui/memtrace/spikes/memwal/spike.mjs` from the memwal spike directory to complete account creation and add MEMWAL_ACCOUNT_ID to `.env`. MemWal bridge (remember/recall) remains P1, targeted at Jun 16 per BUILD-PLAN. Fallback: MemWal account on mainnet after mainnet SUI funding; P0 trace layer is fully independent.
2. `@mysten/walrus` SDK vs raw publisher HTTP: which is fewer lines and fewer failure modes for publish plus read? **Answer (S1 spike, 2026-06-10):** Raw HTTP wins. Curl-based publish: 4 lines, no dependencies. SDK blocked by NVM initialization failure in test environment; deferred to Phase 2. Raw HTTP already proven for 16KB and 1MB round-trips. Recommendation: use raw HTTP for MVP.
3. Walrus blob ID string form returned by publisher vs what the aggregator URL expects (base64url vs base36): confirm with the round-trip spike, record in CLAUDE.md. **Answer (S1 spike, 2026-06-10):** Base64-URL (RFC 4648, no padding). String returned in `newlyCreated.blobObject.blobId`. Example IDs: `tZXVxMmz7HxVO0eY43sJ-YI8CW3IZZkFcpNKHOGHk8Q` (16KB) and `BGy4rRKIAYIcUp3bKOvugg5pXQNKk9ja5i2xIR4JrBw` (1MB). Works directly in aggregator URL `GET /v1/blobs/<blobId>` without URL encoding. Round-trip verified byte-for-byte.
4. Does the Leash `activity_log::checkpoint` stay, or does Leash adopt the MemTrace anchor? Decision: Leash keeps its own on-chain log (its track requirement); the MemTrace adapter writes a parallel trace. No Leash Move changes needed.
