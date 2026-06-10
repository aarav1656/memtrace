# MemTrace build plan, Jun 10 to Jun 21

Phased, gated, solo-builder-with-agents. Each phase has an exit gate; do not start the next phase until the gate is green or a fallback is recorded in PRD.md section 13. Cardinal rule inherited from the Leash build: spike the riskiest external dependency first, write no product code against an unproven API.

Agent assignments reference `.claude/agents/`. Bulk file generation is delegated to Codex/Codebuff per CLAUDE.md delegation policy; the named subagent specs the work and reviews the output.

---

## Phase 0, Day 1 (Jun 10): spikes + scaffold

**Owner: main session (architecture decisions live here).**

- [ ] S1 Walrus round-trip spike: `curl -X PUT "$WALRUS_PUBLISHER/v1/blobs?epochs=15" --data-binary @test.jsonl`, capture blobId, `curl "$WALRUS_AGGREGATOR/v1/blobs/<id>"`, byte-equality check. Also try `@mysten/walrus` SDK for the same round trip. Pick the simpler one, record choice + blob ID encoding quirks in PRD section 6 and KNOWN-RPC-ISSUES.md.
- [ ] S2 MemWal spike: `pnpm add @mysten-incubation/memwal`, `generateDelegateKey`, `createAccount` (determine testnet vs mainnet-only), `rememberAndWait("test fact")`, `recall({query:"test"})`. Record account model + network constraint.
- [ ] S3 Scaffold: pnpm workspace (sdk, cli, adapters/*, web), Move package skeleton compiling empty, .env.example, fixtures dir. Delegate scaffold generation to Codex with the exact layout from CLAUDE.md.

**Gate G0:** both spikes produce real blob ID / real recall result, pasted into PRD section 13 answers. Fallbacks decided if either fails.

## Phase 1, Day 2 (Jun 11): Move package

**Owner: `memtrace-move-engineer`.**

- [ ] `trace.move`: `TraceAnchor`, `TraceCap`, `create`, `checkpoint`, `start_session`, events, named error codes (ECapMismatch, ERewind, EBadHash length check).
- [ ] `trace_tests.move`: positive paths plus one negative test per abort code (wrong cap, to_seq rewind, hash wrong length). Style-match the Leash test discipline.
- [ ] Deploy testnet, record IDs in `deployment.json`, run one real `create` + `checkpoint` tx via CLI script, capture digests.

**Gate G1:** `sui move test` 100% pass; live anchor object on testnet explorer with one checkpoint event.

## Phase 2, Days 3-4 (Jun 12-13): SDK core

**Owner: `memtrace-ts-engineer`.**

- [ ] `chain.ts`: canonical JSON, blake2b-256, entry hashing, chain verification. Generate `fixtures/chain-golden.jsonl` (20 entries, known hashes) and lock with a test.
- [ ] `trace.ts`: append (buffer + crash spill file), auto-checkpoint scheduler (interval + size triggers).
- [ ] `walrus.ts`: publish/fetch with retry + backoff per S1 findings.
- [ ] `anchor.ts`: checkpoint tx build/submit, anchor + event reads (reuse `@mysten/sui` patterns, idempotent retry on same to_seq).
- [ ] `resume.ts`: anchor read, segment fetch, chain verify, state extraction, `tail(n)`.
- [ ] `pnpm e2e:roundtrip` script: 100 entries, checkpoint, hard-kill the process, resume in a new process, verify. Against live testnet.
- [ ] `pnpm e2e:tamper`: mutate one entry in a fetched segment copy, verify must fail naming the seq.

**Gate G2:** both e2e scripts green against live testnet, run twice consecutively.

## Phase 3, Day 4 (Jun 13, parallel with late Phase 2): Leash adapter + 24/7 trace

**Owner: `memtrace-ts-engineer`, reviewed by main session.**

- [ ] `adapters/leash`: poll Leash relay cycle output (its existing event stream / log interface, public surfaces only), map to entries (`observation` price tick, `decision` signal, `action` order submit, `error` rejection), append via SDK.
- [ ] Run it 24/7 against the live Leash testnet deployment from this day forward. systemd/launchd or a tmux-kept process plus a cron health check.

**Gate G3:** checkpoints appearing on explorer every 5 minutes; trace survives one deliberate kill-and-resume.

## Phase 4, Days 5-6 (Jun 14-15): CLI + web replay

**Owner: `memtrace-ts-engineer` (CLI), `memtrace-frontend-engineer` (web). Parallel.**

CLI:
- [ ] `init, log, show, verify, resume, replay, checkpoint --stdin`, `--json` everywhere. Commander or citty; bulk scaffold via Codex.
- [ ] `verify` exit codes 0/1, tamper message names the broken seq.

Web:
- [ ] Anchor header, timeline scrubber (kind-colored), live tail, in-browser verify animation, Walrus + explorer links. Read-only, no wallet for viewing.
- [ ] Anti-AI-slop frontend rules apply (`~/.config/agent-rules/anti-ai-slop-frontend.md`). Visual verify via headless browser before build. Deploy Vercel, then production deploy verification gate (curl health, console-error capture).

**Gate G4:** `memtrace-qa-verifier` runs the full outsider flow: given only an anchor ID and the README, fetch, inspect, verify, and replay a trace without help. Web URL public and error-free in console.

## Phase 5, Day 7 (Jun 16): MemWal bridge + generic adapter (P1)

**Owner: `memtrace-ts-engineer`.**

- [ ] `memwal.ts`: remember/recall wired into SDK; `memtrace recall` CLI command.
- [ ] Seed cross-session lessons from the Leash trace (distill rejections/fills into facts).
- [ ] `adapters/vercel-ai`: `withMemTrace()` wrapping a model; `demo/research-agent.ts` 30-line example using it (second traced agent).

**Gate G5:** `memtrace recall "<question>"` returns a fact stored 2+ sessions earlier; example agent produces its own anchor + timeline.

## Phase 6, Day 8 (Jun 17): handoff, diff, mainnet (P1)

- [ ] `memtrace diff <sA> <sB>`: first divergent seq, side-by-side.
- [ ] Handoff demo: agent on machine/process A killed, `demo/handoff.sh` resumes the same anchor from a clean directory (simulates second machine).
- [ ] Mainnet: publish Move package, create one mainnet anchor, 5+ checkpoints (prize structure favors mainnet; non-optional if G5 done on time).

**Gate G6:** handoff script green from a clean clone; mainnet anchor URL recorded in README.

## Phase 7, Day 9 (Jun 18): self-audit

**Owner: `memtrace-qa-verifier`.**

- [ ] `rg -n "TODO|FIXME|stub|mock|fake|placeholder|unimplemented" --type-add 'move:*.move' -tmove -tts` across repo; zero unaddressed hits.
- [ ] Negative-path sweep: wrong cap, rewind, tampered segment, expired blob, relayer down, publisher 5xx mid-checkpoint (must retry idempotently).
- [ ] No silent catches; console capture on web clean.
- [ ] README claims vs code paths cross-check (every claimed feature has a script/test that exercises it).
- [ ] KNOWN-RPC-ISSUES.md complete.

**Gate G7:** audit report clean or all findings fixed same day.

## Phase 8, Days 10-12 (Jun 19-21): demo + submission

- [ ] Record 3-minute demo per PRD section 8 (kill/resume, verify + tamper, recall, withMemTrace).
- [ ] README final: one-liner, architecture diagram, live URLs, anchor/package IDs, metrics snapshot (entries, sessions, checkpoints), non-goals section, "first production user: Leash" cross-link.
- [ ] Submission form; public GitHub; metrics screenshots.
- [ ] Buffer for whatever broke.

**Gate G8:** submitted. Leash relay + MemTrace feeder both still running for the Jul 8 shortlist and Jul 20 demo days.

---

## Standing daily checks (any agent, first action of the day)

1. Is the 24/7 Leash trace feeder alive? If not, fix before anything else.
2. `pnpm e2e:roundtrip` still green?
3. Any new KNOWN-RPC-ISSUES entries from overnight logs?
