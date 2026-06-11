# MemTrace Audit Round 1

**Date:** 2026-06-11
**Auditor:** memtrace-qa-verifier (adversarial subagent)
**Scope:** Full checklist per `.claude/agents/memtrace-qa-verifier.md`
**Build state:** Phase 1 complete (Move package deployed), Phase 2 complete (SDK + e2e), Phase 3 in progress (Leash adapter wired), Phase 4 in progress (CLI built, web built but not deployed)

---

## 1. Kill-Resume Invariant

### 1a. demo/kill-resume.sh (post-checkpoint kill)

**Command:**
```
bash demo/kill-resume.sh
```

**Result: PASS**

```
[anchor] start_session digest=891ZekaHk6ozSQsJ2pF1aDgUALDhcCCnR3E8f3zEhQP7
[appender] 100 entries appended. Checkpointing to testnet...
[trace] published segment blob=Uu7sX0nVwaYdtrCw2yLg91UvKtFWV-t9sLOfKJIdPDg seqs=601..700
[anchor] checkpoint tx digest=DmQtn7VZizm8dsk4Yy9vmkXu4Pa7V6GwZAKW9HTCf6Au
  anchor.entryCount: 701, anchor.sessionCount: 7
  kill -9 20069
  [verifier] Chain verification: PASS
  Root hash matches on-chain anchor: PASS
=== DEMO PASSED ===
```

Walrus blob: `Uu7sX0nVwaYdtrCw2yLg91UvKtFWV-t9sLOfKJIdPDg`
Sui tx: `DmQtn7VZizm8dsk4Yy9vmkXu4Pa7V6GwZAKW9HTCf6Au`

### 1b. Mid-checkpoint SIGKILL

**Test:** Spawned appender, sent SIGKILL after 5 seconds (during Walrus PUT, which takes ~10s). Checked anchor state.

**Result: PASS (anchor uncorrupted)**

```
[mid-checkpoint-test] PID=22722
[mid-checkpoint-test] Waiting 5s then SIGKILL (during Walrus publish ~10s)...
[appender] 100 entries appended. Checkpointing to testnet...
[mid-checkpoint-test] SIGKILL!
EXPECTED: meta NOT written (killed mid-checkpoint)

Anchor after mid-checkpoint kill:
  entryCount: 701  (unchanged from last successful checkpoint)
  latestBlobId: Uu7sX0nVwaYdtrCw2yLg91UvKtFWV-t9sLOfKJIdPDg

PASS: anchor entry_count unchanged at 701 - mid-checkpoint kill is safe
```

The un-checkpointed entries remain in `.e2e-spill.jsonl` and would be recovered on the next session. This is documented expected behavior per PRD section 5 (liveness gap vs rewrite).

**Finding F1 (P2):** The demo/kill-resume.sh script only demonstrates post-checkpoint kill, not mid-checkpoint kill. The QA spec requires demonstrating mid-checkpoint kill. The anchor is proven safe in ad-hoc testing (above) but the demo script does not cover this scenario. A judge running kill-resume.sh would not see the mid-checkpoint safety proven on camera. Add a `--mid-checkpoint` mode or a second demo script.

---

## 2. Tamper Detection

**Command:**
```
node scripts/e2e-tamper.js   # body byte flip
# Plus four-mode manual test via test-tamper.mjs
```

**Result: ALL FOUR MODES PASS**

### Mode 1: Body byte flip (e2e-tamper.js, production test)
```
[e2e:tamper] Mutating entry seq=651 (index 50)...
  Added: TAMPERED=true, tampered_value="an_attacker_changed_this"
[e2e:tamper] PASS: tamper correctly detected at seq 651
  Reason: hash mismatch at seq 651
```

### Mode 2: Hash field flip
```
[TEST2: hash flip] ok=false, badSeq=621 (expected ~621)
  PASS: correct seq named
```

### Mode 3: Reorder two adjacent entries
```
[TEST3: reorder entries 631 and 632] ok=false, badSeq=632
  PASS: reorder detected
```

### Mode 4: Truncation (remove last 5 entries)
```
[TEST4: truncate last 5 entries] chain ok=true
  PASS: root mismatch detected (truncated root != anchored root)
  truncated root: b8e38bddfdae6309895f1dbba375b231e774db65118b51eda771aa8277a8b784
  anchored root:  d88acd1497d95f224128c5a0df41166ca6eec247a55cce4afbf3c4df3d85dffd
```

All tamper modes correctly detected. Truncation is caught by the root-hash comparison step, not the chain-internal verify.

---

## 3. Outsider Flow (Gate G4)

**Scenario:** Fresh directory, only README and anchor ID `0x493fd61378b0a0fd45bdbacaff5e08d7664467b82d65df2f6f6fe441f26b9b58` provided.

**Result: PARTIAL PASS with usability issue**

**Finding F2 (P1):** The CLI's `loadConfigFromEnv()` function requires `TRACE_ANCHOR_ID`, `TRACE_CAP_ID`, and `MEMTRACE_PACKAGE_ID` even for read-only commands (log, verify, resume, replay). The `--anchor` flag overrides the anchor ID at use-time but `readConfig()` still calls `loadConfigFromEnv()` which throws before reaching the anchor override.

Evidence:
```
$ cd /tmp && node /path/to/memtrace/cli/dist/index.js --anchor "0x493fd61..." verify
[verify] failed: Error: [cli] missing env var: MEMTRACE_PACKAGE_ID

$ cd /tmp && MEMTRACE_PACKAGE_ID=0x829... node .../cli/dist/index.js --anchor "0x493fd..." verify
[verify] failed: Error: [cli] missing env var: TRACE_ANCHOR_ID
```

Once the minimum env vars are set (MEMTRACE_PACKAGE_ID, TRACE_ANCHOR_ID, TRACE_CAP_ID), the outsider flow works:
```
$ MEMTRACE_PACKAGE_ID=0x8299... TRACE_ANCHOR_ID=0x493fd... TRACE_CAP_ID=0x0000 \
  node .../cli/dist/index.js --anchor "0x493fd..." verify

verifying anchor 0x493fd61378b0a0fd45bdbacaff5e08d7664467b82d65df2f6f6fe441f26b9b58
fetching blob Uu7sX0nVwaYdtrCw2yLg91UvKtFWV-t9sLOfKJIdPDg from Walrus...
loaded 100 entries, recomputing hash chain...
OK  100 entries verified
root:  d88acd1497d95f224128c5a0df41166ca6eec247a55cce4afbf3c4df3d85dffd
blob:  Uu7sX0nVwaYdtrCw2yLg91UvKtFWV-t9sLOfKJIdPDg
```

PRD section 3 (Persona C) states: "Anyone holding the blob ID can... run `memtrace verify`." The current UX requires the outsider to know `MEMTRACE_PACKAGE_ID` and `TRACE_CAP_ID` (a write credential). Read-only commands should not require `TRACE_CAP_ID`.

**Note:** No README.md exists yet (scheduled for Day 10, Jun 19). This means the outsider flow cannot be tested against the README.

---

## 4. Move Negative Paths (On-Chain)

**Move unit tests:**
```
sui move test
Test result: OK. Total tests: 9; passed: 9; failed: 0
```

All three abort codes tested:
- `test_checkpoint_rejects_foreign_cap` -> ECapMismatch (code 0)
- `test_checkpoint_rejects_rewind` -> ERewind (code 1)
- `test_checkpoint_rejects_bad_hash_length` -> EBadHashLength (code 2)
- `test_start_session_rejects_foreign_cap` -> ECapMismatch (code 0)

**Live testnet negative path tests:**

### Rewind checkpoint (to_seq=100, entry_count=701):
```
Status: failure
Digest: FFcUhhrywAeci45xhnNVzyMP1rZ8eT5U4TqdYN3XYQiY
Error: MoveAbort(... trace::checkpoint }, 1) in command 0
abort_code: 1, fn: checkpoint
RESULT: PASS - tx rejected as expected  [ERewind]
```

### Foreign cap (leash cap vs main anchor):
```
Status: failure
Digest: 3Ske9gCGCtfMHtyJwXQXbxLuU8pt9u3VVLfA2kCboa5S
Error: MoveAbort(... trace::checkpoint }, 0) in command 0
abort_code: 0, fn: checkpoint
RESULT: PASS - tx rejected as expected  [ECapMismatch]
```

Both negative paths abort on-chain with the correct named error codes.

---

## 5. Failure Injection

### Bad publisher URL:
```
[walrus] publish attempt 1 failed, retrying in 500ms: TypeError: fetch failed
[walrus] publish attempt 2 failed, retrying in 1000ms: TypeError: fetch failed
[walrus] publish attempt 3 failed, retrying in 2000ms: TypeError: fetch failed
[walrus] publish attempt 4 failed, retrying in 4000ms: TypeError: fetch failed
[walrus] publish failed after 5 attempts: TypeError: fetch failed
```

Retry with backoff works. Error is loud. However:

**Finding F3 (P2):** The final thrown error after exhausting retries is the JavaScript-native `TypeError: fetch failed` (not prefixed with `[walrus]`). The intermediate retry log lines do have `[walrus]` prefix but the terminal error that propagates to the caller does not. In the `TraceSession.checkpoint()` path this is caught and logged as `[trace] checkpoint failed, buffer retained for retry`. The agent loop continues. Actionable feedback is present but the root cause error loses its module prefix at the throw boundary.

### Spill file safety during checkpoint failure:
```
Spill file has 5 entries
PASS: append wrote to spill file correctly
[trace] checkpoint failed, buffer retained for retry: ...
checkpoint() returned: null
PASS: agent loop continued after checkpoint failure
Spill file still has 5 entries after failed checkpoint
PASS: spill file preserved after checkpoint failure (retry possible)
```

The agent loop continues after checkpoint failure. The spill file retains entries.

### Expired/invalid blob ID:
```
[walrus] fetch attempt 1 failed, retrying in 500ms: Error: walrus aggregator HTTP 400: Invalid URL...
PASS: error thrown: Error: walrus aggregator HTTP 400: ...
```

Properly propagated.

**Finding F4 (P2):** `loadCursorState()` in `adapters/leash/src/index.ts:115-122` silently swallows JSON parse errors and returns `null` with no log message. This is benign (corrupted state file is treated as no state) but violates the "no silent catches" rule in CLAUDE.md.

```typescript
function loadCursorState(statePath: string): CursorState | null {
  if (!existsSync(statePath)) return null;
  try {
    return JSON.parse(readFileSync(statePath, "utf-8")) as CursorState;
  } catch {
    return null;  // SILENT: no console.error here
  }
}
```

---

## 6. Pre-Submission Audit (Gate G7)

### 6a. TODO/stub/mock/placeholder sweep
```bash
grep -rn "TODO|FIXME|XXX|unimplemented|NOT_IMPLEMENTED" \
  --include="*.ts" --include="*.mjs" --include="*.move" \
  (excluding node_modules, dist)
```
**Result: ZERO hits in production code.**

Stub-like text found only in:
- `adapters/vercel-ai/src/index.ts:9` - JSDoc comment: "Currently a no-op stub since MemWal requires mainnet SUI"
- `demo/src/research-agent.ts:9,42` - anti-stub defensive comments

**Finding F5 (P1):** The `recallContext` option in `withMemTrace()` (`adapters/vercel-ai/src/index.ts`) is accepted in the API but silently ignored. When a caller passes `recallContext: true`, no recall is injected, no warning is logged, and the behavior is identical to `recallContext: false`. The comment says "currently a no-op stub." By CLAUDE.md rules, a feature that is claimed in the interface but does nothing is a placeholder. The option should either be removed from the public interface or log a warning when set to `true`.

Evidence:
```typescript
export interface WithMemTraceOptions {
  trace: MemTrace;
  recallContext?: boolean;   // accepted but never read in generate()
  recallQuery?: string;      // accepted but never read in generate()
}
// ... in generate():
const { trace } = opts;      // recallContext destructured and dropped
```

### 6b. TypeScript compilation
```
pnpm --filter @memtrace/core exec tsc --noEmit   -> exit 0 (clean)
pnpm --filter memtrace exec tsc --noEmit          -> exit 0 (clean)
pnpm --filter @memtrace/web exec tsc --noEmit     -> exit 0 (clean)
```

### 6c. Silent catches check
```bash
grep -n "catch\s*\{" (non-dist source files)
```

Found:
- `cli/src/index.ts:772` - `catch` then `throw new Error(...)` (re-throw with context, not silent)
- `adapters/leash/src/index.ts:119` - `catch { return null; }` **SILENT** (Finding F4 above)

### 6d. README claims vs code paths

**Finding F6 (P1):** No README.md exists yet. Per BUILD-PLAN this is scheduled for Day 10 (Jun 19) and is not a regression at Day 1. However, the PRD demo script (section 8) references a web URL ("Left web replay") that has no deployed URL yet. BUILD-PLAN Gate G4 (Phase 4, Day 14-15) includes the Vercel deploy. This is pre-gate, so not a blocking finding, but recorded for tracking.

### 6e. `diff` command missing

**Finding F7 (P2):** The `diff` command listed in PRD section 4.4 is not implemented. Per BUILD-PLAN it is P1 Phase 6 (Jun 17). This is correctly scheduled post-P0 and not a current gate failure. Audit flag for submission day.

### 6f. Web build
```
pnpm --filter @memtrace/web exec next build   -> completed successfully
  Route (app)  /  18.2 kB  (120 kB total)
  ○ (Static)  prerendered as static content
```

### 6g. CLI test suite
```
cli test: No test files found, exiting with code 1
```

**Finding F8 (P2):** The CLI package has no unit tests (`vitest run` exits 1). There is no `cli/src/*.test.ts`. This makes `pnpm -r test` fail. Root-workspace `package.json test` script fails because `pnpm -r test` includes cli. SDK tests pass (27/27). The CLI relies on e2e testing only.

### 6h. Chain golden vectors

The `fixtures/chain-golden.jsonl` file exists and is exercised in `sdk/src/chain.test.ts` (27 tests passing).

---

## 7. Honesty Check

**PRD section 5 (trust model):**
> "MemTrace proves log integrity and continuity, not that the agent's decisions were good or that the log is complete in real time."

**CLAUDE.md rule 7:**
> "MemTrace proves integrity and continuity of the log, not decision quality, not real-time completeness. Docs and demo language must never say 'proves the agent behaved correctly'."

**PRD section 8 (demo script) states:**
> "MemTrace proves you can always know exactly what it did."

**Finding F9 (P1):** The phrase "MemTrace proves you can always know exactly what it did" (PRD section 8, judge takeaway sentence) overclaims. MemTrace proves the checkpointed portion of the log is unaltered. It cannot prove the log is complete (an operator can omit checkpoints between cycles), and it cannot prove the agent "exactly" did anything - only that the log entries were not retroactively edited. The honest claim is "proves the checkpointed log has not been altered since it was anchored." The PRD's own trust model section (5) says this correctly; the demo script tagline contradicts it.

No em-dashes found in any markdown source files.
No prize amounts found in any doc.
No LOC counts found in any doc.

---

## Summary Table

| ID | Sev | Title | Status |
|----|-----|-------|--------|
| F1 | P2 | demo/kill-resume.sh does not demonstrate mid-checkpoint kill | OPEN |
| F2 | P1 | CLI read-only commands require TRACE_CAP_ID (write credential) | OPEN |
| F3 | P2 | Final walrus publish error loses [walrus] prefix at throw boundary | OPEN |
| F4 | P2 | loadCursorState() in leash adapter silently swallows JSON parse errors | OPEN |
| F5 | P1 | withMemTrace() recallContext option accepted but silently ignored | OPEN |
| F6 | P1 | README.md not yet created; no Vercel deploy URL exists | PRE-GATE |
| F7 | P2 | memtrace diff command not implemented (P1, Phase 6) | PRE-GATE |
| F8 | P2 | CLI package has no unit tests; pnpm -r test fails | OPEN |
| F9 | P1 | Demo tagline "proves you can always know exactly what it did" overclaims | OPEN |

**GATE VERDICT: FAIL**

Blocking findings for Gate G7: F2 (outsider flow requires write credential), F5 (undocumented no-op in public API), F9 (honesty violation in demo language).

Pre-gate items (F6, F7) are on schedule and not regressions.

Non-blocking findings (F1, F3, F4, F8) should be fixed before submission but do not block current phase gates G1/G2.

---

## Evidence Appendix

### Live Anchor
- Anchor ID: `0x493fd61378b0a0fd45bdbacaff5e08d7664467b82d65df2f6f6fe441f26b9b58`
- Package: `0x8299d1d2860de44e3cf94397da2972ad511a9018e1a1efdcee5dc41e4e8f773b`
- Entry count at audit time: 701
- Sessions at audit time: 7

### On-Chain Negative Path Digests
- ERewind test: `FFcUhhrywAeci45xhnNVzyMP1rZ8eT5U4TqdYN3XYQiY` (failed with abort_code=1)
- ECapMismatch test: `3Ske9gCGCtfMHtyJwXQXbxLuU8pt9u3VVLfA2kCboa5S` (failed with abort_code=0)

### E2E Round Trip Digest
- Latest kill-resume blob: `Uu7sX0nVwaYdtrCw2yLg91UvKtFWV-t9sLOfKJIdPDg`
- Latest anchor tx: `DmQtn7VZizm8dsk4Yy9vmkXu4Pa7V6GwZAKW9HTCf6Au`

### Move Tests
```
Test result: OK. Total tests: 9; passed: 9; failed: 0
```

### SDK Tests
```
Tests  27 passed (27)
```
