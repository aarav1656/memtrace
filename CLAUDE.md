# MemTrace, agent operating manual

Read PRD.md first. It is the product contract. BUILD-PLAN.md is the task sequence. This file is how you work in this repo.

## What this project is

Verifiable agent memory on Walrus: hash-chained JSONL decision logs published as Walrus blobs, anchored on Sui via a cap-gated `TraceAnchor` object, with resume-after-crash, a git-shaped inspection CLI, a web replay timeline, and a MemWal semantic-recall bridge. Sui Overflow 2026, Walrus track. Deadline 2026-06-21.

## Hard rules

1. **Standalone product.** Never import Leash/provenant code into this repo. The Leash adapter (`adapters/leash`) talks to Leash through public interfaces only (events, RPC, env-configured IDs). If you find yourself copying a file from `/Users/kamal/sui/provenant`, stop and re-implement the minimal piece here.
2. **No mocks, no stubs, no placeholders.** Every Walrus call hits a real publisher. Every Sui call hits real testnet/mainnet. Every MemWal call hits the real relayer. No file named `*-mock*` or `*-stub*`. No `TODO` left in committed code. (Global CLAUDE.md Part A/B applies in full.)
3. **The hash-chain spec in PRD.md section 4.1 is frozen.** Canonical JSON = sorted keys, no whitespace, UTF-8; blake2b-256; genesis prev = 32 zero bytes. Any change requires regenerating `fixtures/chain-golden.jsonl` and a PRD edit in the same commit.
4. **Verified-API table (PRD section 6) is the only trusted API memory.** Before using any MemWal/Walrus/Sui surface not in that table, verify against live docs (`curl https://r.jina.ai/<url>` for JS-rendered docs) or local repo code, then add a row.
5. **Monotonic checkpoint invariant:** `to_seq >= anchor.entry_count` asserted in Move. Never weaken. Negative test must exist for it.
6. **No admin override paths in Move.** Cap is the only write authority. Auditor judges look for backdoors; absence is the feature.
7. **Honest claims only.** MemTrace proves integrity and continuity of the log, not decision quality, not real-time completeness. Docs and demo language must never say "proves the agent behaved correctly".
8. Markdown style: no em dashes, no " -- ", no prize amounts, no LOC counts in any doc.

## Repo layout

```
memtrace/
  PRD.md  CLAUDE.md  BUILD-PLAN.md  KNOWN-RPC-ISSUES.md
  .claude/agents/          # subagent definitions
  move/                    # Move package `memtrace`
    sources/trace.move
    tests/trace_tests.move
  sdk/                     # @memtrace/core (TypeScript, ESM)
    src/{chain.ts, trace.ts, walrus.ts, anchor.ts, resume.ts, memwal.ts, index.ts}
    fixtures/chain-golden.jsonl
  cli/                     # `memtrace` bin, thin over sdk
  adapters/
    vercel-ai/             # withMemTrace()
    leash/                 # Leash relay -> trace entries
  web/                     # Next.js replay timeline (Vercel)
  demo/                    # example agents + demo scripts
  scripts/                 # deploy, seed, e2e
```

## Commands

```bash
# Move
cd move && sui move build && sui move test          # all tests must pass, every abort code negative-tested
sui client publish --gas-budget 200000000           # deploy (record IDs in deployment.json)

# TS workspaces (pnpm)
pnpm install --ignore-scripts
pnpm -r build && pnpm -r test
npx tsc --noEmit -p sdk && npx tsc --noEmit -p cli  # typecheck gate before any commit

# E2E (the gate that matters)
pnpm e2e:roundtrip    # append 100 entries -> checkpoint -> kill -> resume -> verify, against live testnet
pnpm e2e:tamper       # edited segment must fail verify with correct seq reported

# Web
cd web && npx tsc --noEmit && npx next dev          # visual verify with /browse BEFORE next build
```

## Environment (.env, never committed, never echoed)

```
SUI_NETWORK=testnet
MEMTRACE_PACKAGE_ID=        # after deploy
TRACE_ANCHOR_ID=
TRACE_CAP_ID=
SUI_KEYPAIR_PATH=~/.sui/sui_config/...   # signer for checkpoint txs
WALRUS_PUBLISHER=https://publisher.walrus-testnet.walrus.space
WALRUS_AGGREGATOR=https://aggregator.walrus-testnet.walrus.space
WALRUS_EPOCHS=15
MEMWAL_KEY=                 # delegate private key hex (user provides, never ask in chat)
MEMWAL_ACCOUNT_ID=
MEMWAL_NAMESPACE=memtrace-dev
```

Secrets go in `.env` by the user. Never request key material in conversation; instruct the user to fill `.env` themselves.

## Anti-stall rules (an agent was killed for this once)

Never run watch modes or foreground servers. vitest is always `vitest run`. Dev servers start backgrounded, get curl-polled, get killed. Wrap long commands in `timeout N` (e2e 420, builds 300, tests 180).

## Definition of done (every task)

1. `tsc --noEmit` clean, `sui move test` clean.
2. The specific flow exercised for real: CLI command actually run, tx digest captured, blob fetched back from aggregator. Paste proof (digest/URL/output) in the task report.
3. No silent catches; every catch logs with component prefix.
4. KNOWN-RPC-ISSUES.md updated the moment any Walrus/Sui/MemWal quirk is discovered.
5. Frontend work: visually verified in a real browser session before `next build` (frontend verification protocol in global CLAUDE.md).

## Delegation policy (cost discipline)

Claude (Opus/Fable) plans, reviews, and makes architecture calls. Bulk file writing (boilerplate routes, CLI command scaffolds, component shells, test scaffolds) goes to Codex (`codex:codex-rescue` agent or `codebuff --free`) with full specs batched. Subagent model tiers are set in `.claude/agents/*.md`; default haiku/sonnet, never opus for file generation.

## Demo assets (keep working at all times after Day 4)

- Live testnet trace anchor with the Leash adapter feeding it 24/7. If the feeder dies, restarting it is P0 over any feature work.
- `demo/kill-resume.sh`: the on-camera script. Must work on every commit to main after Day 5.
- Web replay deployed on Vercel; URL in README.

## Current state

Greenfield (2026-06-10). PRD and plans written, no code yet. Start at BUILD-PLAN.md Phase 0.
