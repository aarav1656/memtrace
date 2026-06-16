# MemTrace

**Verifiable, persistent, portable memory for AI agents, built on Walrus.**

> Your agent remembers every decision it ever made, proves its history was never rewritten, and survives death.

## What's new (V2)

- **AgentRegistry on-chain shared object** (Sui ERC-8004 analog): Move package now exports an `AgentRegistry` that lets agents opt-in to on-chain discovery. SDK, CLI, and web UI all integrated. Registry object `0x187b493a0345e701356fe77eb00f2a752f505d96a6b3ab31a8e67874bb1b78ef` deployed (commit 4c28119); registryPackageId `0xe5f1c042ecadc81f26009a07c6cc7627a593eb2674dc77988aa2de16e8072647` in deployment.json.
- **Dual-proof agreement display** (F5): Web dashboard now renders both observation (agent reads state) and decision (agent acts) proofs from leash-adapter anchor entries. Live at https://memtrace-neon.vercel.app (commit 3c88750).
- **Confidence-drift heat-map panel** (F6): Real-time decision confidence tracking with sparkline trend + per-session heat strip showing confidence decay over time. Deployed to prod (commit caf0e06).

Every decision an agent makes is appended to a tamper-evident, hash-chained JSONL log, published to Walrus, and anchored on Sui through a cap-gated checkpoint object. A crashed or migrated agent resumes from its last checkpoint with full context. Anyone with the anchor ID can verify the entire history without the operator's cooperation.

Think `git log` + `git fsck` + crash recovery, for agent memory.

Built for Sui Overflow 2026, Walrus track. First production user: Leash, a capped DeepBook trading agent (separate Overflow entry, Agentic Web track) whose every decision streams into a MemTrace anchor 24/7.

## Live on Sui testnet

| What | Where |
|------|-------|
| Move package | `0x8299d1d2860de44e3cf94397da2972ad511a9018e1a1efdcee5dc41e4e8f773b` |
| Demo trace anchor | `0x493fd61378b0a0fd45bdbacaff5e08d7664467b82d65df2f6f6fe441f26b9b58` (800+ entries, 8+ sessions) |
| Leash agent anchor | `0x378e5c489a1bd87a18b59472d1a400c589dae06b5f863a018579f65d4ab6cb5a` (live trading decisions) |
| Latest trace blob | served by any Walrus aggregator, blob ID visible on the anchor object |
| Web replay timeline | https://memtrace-neon.vercel.app (read-only, verifies the chain in your browser) |

## Verify a trace right now, zero setup

You do not need an account, a wallet, env vars, or the operator's permission:

```bash
git clone <this repo> && cd memtrace
pnpm install --ignore-scripts && pnpm -r build

node cli/dist/index.js verify \
  --anchor 0x493fd61378b0a0fd45bdbacaff5e08d7664467b82d65df2f6f6fe441f26b9b58 \
  --package 0x8299d1d2860de44e3cf94397da2972ad511a9018e1a1efdcee5dc41e4e8f773b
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
- **Checkpoint**: segment published to Walrus, then one Sui tx records `(blob_id, to_seq, root_hash)` on the anchor. The Move package rejects any rewind (`to_seq >= entry_count`).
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

## Non-goals

- Not a vector database. Semantic recall delegates to MemWal (integration lands when the MemWal mainnet account is funded; the trace layer is independent of it).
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
