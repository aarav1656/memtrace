# MemTrace Architecture

Verifiable, persistent, portable memory for AI agents, built on Walrus and Sui.

## Component Map

```mermaid
flowchart TD
    subgraph Agents["Agent Layer"]
        A1["TypeScript Agent\n(demo/showcase)"]
        A2["Leash Trading Agent\n(adapters/leash)"]
        A3["Python / LangGraph Agent\n(adapters/python)"]
        A4["Any MCP Client\nClaude Code, Cursor, Claude Desktop"]
    end

    subgraph SDK["@memtrace/core SDK"]
        CH["chain.ts\nblake2b-256 hash chain\ncanonical JSON, genesis prev = 32×0x00"]
        TR["trace.ts TraceSession\nappend, checkpoint,\nspill file crash safety"]
        RE["resume.ts\nresume from anchor + blob"]
        AN["anchor.ts\nsubmitCheckpoint, readAnchor\nSui PTB builder"]
        SE["seal.ts\nsealEncryptSegment\nSeal-encrypted blobs"]
        RP["reputation.ts\ncomputeReputation\n5-factor on-chain score"]
        RG["registry.ts\nregisterAnchor, readRegistryEntries"]
    end

    subgraph Walrus["Walrus Testnet"]
        WP["Publisher\npublisher.walrus-testnet.walrus.space"]
        WA["Aggregator\naggregator.walrus-testnet.walrus.space"]
    end

    subgraph Sui["Sui Testnet"]
        PKG["Move Package\n0xe5f1c042...\ntrace + registry modules"]
        TA["TraceAnchor (shared)\ncap-gated, monotonic,\nno admin override"]
        TC["TraceCap (owned)\nonly write authority"]
        AR["AgentRegistry (shared)\n0x187b493a...\nopt-in agent discovery"]
    end

    subgraph Web["Web Frontend\nmemtrace-sui.vercel.app"]
        RP_PAGE["/ Replay Timeline\nscrubber, live tail 15s poll"]
        AG_PAGE["/agents Leaderboard\ndiscoverAnchors, reputation badge"]
        VP["VerifyPanel\nin-browser blake2b chain check"]
        TP["TamperPanel\nedit any entry, watch chain catch it"]
        DP["DualProofPanel\nMemTrace vs Leash ActivityLog count"]
        CP["ConfidenceDriftPanel\ndecision confidence sparkline + heat strip"]
    end

    subgraph CLI["CLI\n(memtrace bin)"]
        C_VER["verify"]
        C_LOG["log / show / replay"]
        C_RES["resume"]
        C_DIFF["diff s-3 s-4"]
        C_CHK["checkpoint"]
        C_RECALL["recall"]
    end

    subgraph MCP["MCP Server"]
        M1["memtrace_resume\nmemtrace_log\nmemtrace_show"]
        M2["memtrace_verify (read-only)\nmemtrace_append\nmemtrace_checkpoint"]
    end

    A1 & A2 & A3 --> TR
    A4 --> MCP
    TR --> CH
    TR -->|"JSONL blob"| WP
    TR -->|"spill file\ncrash safety"| TR
    WP -->|"blob_id"| AN
    AN -->|"submitCheckpoint PTB\nblob_id + to_seq + root_hash"| PKG
    PKG --> TA
    TC -.->|"cap authority"| TA

    RE -->|"sui_getObject"| TA
    RE -->|"fetch JSONL"| WA
    RP -->|"computeReputation"| TA

    RG -->|"registerAnchor"| AR

    MCP --> SDK
    CLI --> SDK

    Web -->|"sui_getObject, suix_queryEvents\nread-only, no wallet"| Sui
    Web -->|"fetch JSONL"| WA

    TA -.->|"entry_count\nroot_hash\nlatest_blob_id"| TA
    AR -.->|"AgentRegistered events"| AG_PAGE
```

## Headline Flow: End-to-End Checkpoint

```mermaid
sequenceDiagram
    participant Agent
    participant TraceSession
    participant SpillFile
    participant Walrus
    participant SuiMove

    Agent->>TraceSession: append({ kind:"decision", body:{...} })
    TraceSession->>TraceSession: compute blake2b-256 hash<br/>prev chained, seq monotonic

    Note over TraceSession,SpillFile: crash between here and anchor tx:<br/>spill file retried next cycle

    Agent->>TraceSession: checkpoint()
    TraceSession->>SpillFile: write buffer (crash guard)
    TraceSession->>Walrus: PUT /v1/blobs (JSONL segment)
    Walrus-->>TraceSession: blob_id
    TraceSession->>SuiMove: submitCheckpoint PTB<br/>anchor, cap, blob_id, to_seq, root_hash
    SuiMove-->>TraceSession: tx digest (Checkpoint event emitted)
    TraceSession->>SpillFile: delete (success)

    Note over Agent: crash here: anchor intact at last checkpoint,<br/>tail is in spill file, retried on resume

    Agent->>TraceSession: (new process) resume()
    TraceSession->>SuiMove: sui_getObject(anchor_id)
    SuiMove-->>TraceSession: entry_count, root_hash, latest_blob_id
    TraceSession->>Walrus: GET /v1/blobs/<blob_id>
    Walrus-->>TraceSession: JSONL segment
    TraceSession->>TraceSession: verifyChain(): recompute every hash,<br/>compare root to on-chain anchor
    TraceSession-->>Agent: last state entry, tail(n), verify() pass
```

## Component Descriptions

### Move Package (`move/`, `move-seal/`)

Two modules deployed to Sui testnet. The primary module (`memtrace::trace`, package `0xe5f1c042...`) exports `TraceAnchor` (a shared object holding `entry_count`, `root_hash`, `latest_blob_id`, `session_count`) and `TraceCap` (an owned capability token). The `checkpoint()` function enforces two hard invariants at the Move VM level: the presenter must hold the matching `TraceCap`, and `to_seq >= anchor.entry_count` (monotonic, no rewind). There is no admin function. The `registry` module exports `AgentRegistry` (shared object `0x187b493a...`) and a `register()` entry that anchors opt in to the on-chain discovery leaderboard.

The Seal sub-package (`move-seal/`, package `0xbfa29822...`) is the Mysten Seal threshold-encryption companion. Agents that pass a `sealConfig` encrypt each JSONL segment before publishing to Walrus; the on-chain anchor commits the blake2b-256 hash of the ciphertext, not the plaintext, so the integrity proof survives without revealing the content. The SDK's `isEncryptedSegmentBlob` / `parseEncryptedSegmentBlob` helpers handle the verify path for encrypted segments. Note: this path is wired in the SDK and tested (19 unit tests) but the running showcase agent does not yet pass `sealConfig` in its `.env` configuration (see Honest Scope).

### SDK (`sdk/`, `@memtrace/core`)

The canonical implementation of the hash-chain spec (blake2b-256, sorted keys, no whitespace, genesis prev = 32 zero bytes). `chain.ts` is the single source of truth; the Python port in `adapters/python/memtrace/chain.py` is proven byte-identical against the golden fixture (`sdk/fixtures/chain-golden.jsonl`). `TraceSession` holds the in-memory buffer, writes entries to a spill file before each Walrus PUT (so a crash during upload leaves the on-chain anchor clean at the prior checkpoint), and clears the spill file only after the Sui transaction confirms. `resumeTrace` reads the anchor, fetches the blob, verifies the chain, and returns the last `state` entry and tail entries to the new process.

### CLI (`cli/`)

A thin shell over the SDK with `--json` output on every command. Read-only commands (`verify`, `log`, `show`, `resume`, `replay`, `diff`) require only `--anchor` and `--package` flags; no credentials needed. Write commands (`checkpoint`) need `TRACE_CAP_ID` and a signer in `.env`. The `recall <query>` command performs semantic recall over verified memory: it rebuilds the chain from on-chain checkpoints, runs `recallFromChain` (sdk/src/recall.ts) to score candidates by meaning, and returns the top-k past memories with their verifying anchor.

### MCP Server (`mcp/`)

Six tools exposed via the Model Context Protocol: `memtrace_resume`, `memtrace_log`, `memtrace_show`, `memtrace_verify` (all read-only, no credentials needed), `memtrace_append`, and `memtrace_checkpoint` (write; require `TRACE_CAP_ID` and keystore path). One config line adds all six tools to Claude Code, Cursor, or Claude Desktop.

### Adapters (`adapters/`)

`adapters/vercel-ai/`: `withMemTrace()` wraps any OpenRouter / OpenAI-compatible model call, appending `observation` entries for prompts and `decision` entries for completions automatically.

`adapters/leash/`: polls the Leash trading agent's ActivityLog on-chain object and relays each event as a MemTrace entry, writing to the Leash adapter anchor (`0x378e5c...`). Runs 24/7 under nohup.

`adapters/python/`: a stdlib-only Python port of the hash chain and Walrus publish path, with a `MemTraceCallbackHandler` that integrates with any LangGraph or LangChain agent via `config={"callbacks": [handler]}`. Blob is published to Walrus, then the root is committed on Sui via `submit_checkpoint` (adapters/python/memtrace/anchor.py): a pure-stdlib RFC 8032 Ed25519 signer BCS-encodes and submits the `trace::checkpoint` PTB over `sui_executeTransactionBlock`, with no `sui` CLI, no `@mysten/sui`, and no native crypto dependency. `TraceSession.checkpoint` runs the anchor when the package/anchor/cap IDs are configured and `SUI_PRIVATE_KEY` is set, and honest-skips it (Walrus blob still published) otherwise.

### Web Frontend (`web/`, Next.js on Vercel)

Fully static export, read-only, no wallet required. The root route (`/`) loads `ReplayPage`: reads the anchor from Sui RPC, fetches the latest JSONL segment from the Walrus aggregator, renders a scrubbed timeline of entries with kind-colored badges. Live tail polls every 15 seconds. The `VerifyPanel` reruns the full blake2b chain in the browser and shows the result against the on-chain root hash. The `TamperPanel` lets a judge edit any entry body and immediately observe the chain break. The `ConfidenceDriftPanel` extracts `confidence` fields from `decision` entries and plots them as a sparkline. `DualProofPanel` reads both the MemTrace `entry_count` from the TraceAnchor and the Leash `ActivityLog.count` from a separate Sui object, showing that two independently authored on-chain systems agree on the event count without coordination (visible only when viewing the Leash adapter anchor).

The `/agents` route runs `discoverAnchors`: queries `Checkpoint` events from the v2 package, groups by anchor, merges with `AgentRegistered` events from the registry, and computes a 5-factor reputation score (entries, checkpoints, sessions, recency, chain integrity) from fully on-chain data. The web frontend queries the v2 package (`0xe5f1c042...`) for all event discovery. The README hero anchor (`0x493fd6...`) and v1 package (`0x8299...`) are a separate, older deployment whose events do not appear in the web leaderboard; see Honest Scope.

### Reputation Formula

Computed entirely from on-chain facts:

| Factor | Max | Source |
|--------|-----|--------|
| Entry count | 40 | `sui_getObject` on anchor (`entry_count / 1000 * 40`) |
| Checkpoint count | 25 | count of `Checkpoint` events (`count / 20 * 25`) |
| Session count | 15 | `sui_getObject` on anchor (`session_count / 10 * 15`) |
| Recency | 15 | age of last Checkpoint event (`max(0, 15 - ageHours * 0.5)`) |
| Chain integrity | 5 | `verifyChain()` over latest Walrus blob (binary) |

Known limitation: recency score decays to zero at 30 hours, but the `isLive` badge threshold is 1 hour. An agent that checkpoints once and goes dark can maintain a non-zero recency score for up to 29 hours past the live window. This is a known discontinuity (see Honest Scope).
