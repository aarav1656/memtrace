# MemTrace Audit Round 2

**Date:** 2026-06-12
**Auditor:** memtrace-qa-verifier (adversarial subagent)
**Scope:** V2 features only (commits 76b73ed, 04166bc, f65dec2, fe7ec35, 8a7a165, 832b213). Round-1 findings not re-litigated.
**Round-1 baseline:** AUDIT-ROUND-1.md (F1-F9; F2/F5/F9 fixed in 53edde9/2017f17/b73c818)

---

## 1. MCP Server

### 1a. Smoke test (smoke.mjs)

**Command:**
```
timeout 300 node mcp/scripts/smoke.mjs
```

**Result: PASS**

```
[smoke] spawning memtrace-mcp server...
[smoke] initialize ok, server version: 0.1.0
[smoke] tools exposed: memtrace_resume, memtrace_log, memtrace_show, memtrace_verify, memtrace_append, memtrace_checkpoint
[smoke] all 6 expected tools present
[smoke] memtrace_verify raw result: {
  "ok": true,
  "entryCount": 100,
  "anchorEntryCount": 801,
  "rootHash": "6507ec0c1d14adb569d2682e09d95222118d04e47f3387cd273706c91fca82c3",
  "blobId": "yhTaZ4jnKzz1vUE207NCl6Dlkzz7unz6we1G4xnmcJY",
  "anchorId": "0x493fd61378b0a0fd45bdbacaff5e08d7664467b82d65df2f6f6fe441f26b9b58"
}
[smoke] verify PASSED: ok=true entryCount=100
[smoke] memtrace_resume ok: { entryCount: 801, sessionCount: 16, tailLength: 5 }
[smoke] ALL GATES PASSED
```

### 1b. Adversarial negative paths

All six tests run via a custom MCP stdio driver:

**T1: memtrace_show with absurd seq (999999999)**
```
isError: true
text: [mcp] memtrace_show failed: Error: seq 999999999 not found in latest segment (available: 701..800)
```
PASS: isError=true, has [mcp] prefix, names the available range.

**T2: memtrace_verify with nonexistent anchor (0x000...001)**

The server does NOT hang. It retries `readAnchor` 5 times with exponential backoff (1s, 2s, 4s, 8s, 16s), then returns isError=true:
```
RESULT: responded after 32060ms
isError: true
text: [mcp] memtrace_verify failed: Error: [anchor] anchor 0x000...001 has no move content
```

**Finding F10 (P1):** While the response is correct (isError=true, [mcp]-prefixed, server stays alive), the 32-second response time is a usability hazard for any MCP client. Claude Desktop and similar clients typically time out tool calls at 30 seconds. An MCP client calling `memtrace_verify` or any other anchor-reading tool with a nonexistent anchor ID will likely receive a timeout error from the client side rather than the clean error from MemTrace. The underlying cause is that `readAnchor` applies a 5-attempt exponential backoff intended for transient testnet lag, but "object has no move content" is a permanent failure that does not benefit from retry. This affects all anchor-reading tools (resume, log, show, verify).

Repro:
```
node /tmp/mcp-verify-nonexistent.mjs
# "RESULT: responded after 32060ms"
```

Expected: permanent errors (`has no move content`) should fail fast (no retry); transient errors (RPC timeout) should retry.

**T3: memtrace_append with invalid kind ("thought")**

The Zod schema rejected the call at the MCP layer. Response was isError=true. PASS.

**T4: memtrace_show with negative seq (-5)**

The Zod schema rejected the call. Response was isError=true. PASS.

**T5: memtrace_append with no anchorId (no env var, no arg)**
```
isError: true
text: [mcp] memtrace_append failed: Error: [mcp] anchorId required: pass it as a tool argument or set TRACE_ANCHOR_ID
```
PASS.

**T6: memtrace_verify with no anchorId**
```
isError: true
text: [mcp] memtrace_verify failed: Error: [mcp] anchorId required
```
PASS.

**Server crash check:** No crash on any adversarial input. All error paths return isError=true and continue serving. Server does NOT exit on malformed tool args.

### 1c. MCP unit tests (27 tests)

```
mcp test: Tests  27 passed (27)
```
PASS.

---

## 2. Trust-But-Verify Panel (web/)

**Target:** https://memtrace-neon.vercel.app

**Playwright test (chromium headless, playwright 1.58.2):**

```
Loading https://memtrace-neon.vercel.app/?anchor=0x493fd61...
Waiting for entries to load...
Available entries in selector: 100

T1: tamper panel has 100 entries loaded                   PASS
T2: tamper correctly detected on seq=702 (Chain broken)  PASS
T3: reset returns panel to idle state                     PASS
T4: invalid JSON disables verify button or shows error    PASS
T5: zero console errors                                   PASS
```

Full tamper flow on seq 702 (not 701 as per audit spec): the panel correctly reports "Chain broken at seq 702" with hash mismatch detail. The "Reset to real data" button restores the idle state with the entry selector visible. Invalid JSON prevents the "Verify tampered copy" button from activating. No `console.error` events during the entire flow.

**Result: PASS (5/5)**

---

## 3. create-memtrace-agent Scaffolder

**Command:**
```
node create/dist/index.js /tmp/scaffold-out-$$ --yes --agent-id test-audit-agent
# (no --init flag)
```

**Generated files:**
- `package.json` with `@memtrace/core: "file:/Users/kamal/sui/memtrace/sdk"` (correct path resolves)
- `tsconfig.json`
- `.env.example` and `.env` (TRACE_ANCHOR_ID= and TRACE_CAP_ID= intentionally empty)
- `.gitignore` containing `.env` (secrets gate present)
- `src/agent.ts`
- `src/init.ts`
- `README.md`

**Secrets leakage check:** Only `MEMTRACE_PACKAGE_ID` (a public on-chain ID, not a secret) appears in generated files. `TRACE_ANCHOR_ID` and `TRACE_CAP_ID` are correctly empty. No private keys, mnemonics, or wallet secrets baked in.

**TODO/stub/mock sweep:** Zero hits in any generated file.

**file: dependency path:** `"@memtrace/core": "file:/Users/kamal/sui/memtrace/sdk"` resolves to an existing directory with a built `dist/` tree. The path is an absolute local path that works inside the monorepo; when published to npm this will be replaced with a semver version (noted in code comment).

**Finding F11 (P2):** The `file:` dependency path in generated `package.json` is machine-specific (`file:/Users/kamal/sui/memtrace/sdk`). Any user who runs `npx create-memtrace-agent` from a different machine (i.e. outside this repo checkout) will get a broken dependency. The scaffolder correctly sets `coreDep = isInsideRepo ? file:path : "^0.1.0"`, but `@memtrace/core` has not been published to npm yet (`create/src/index.ts` comment: "When this scaffolder is installed from npm, change to a real semver"). Until the package is published, `npx create-memtrace-agent` from outside the repo will fail on `npm install` with a "package not found at file:" error. This is a pre-publication issue, not a bug in the current repo-local workflow.

**Finding F12 (P2):** `create/src/index.ts` line 188 has a silent catch in `hasKeystore()`:
```typescript
} catch {
  return false;  // no log on JSON parse failure
}
```
The impact is minor (a corrupted keystore silently returns "no keystore found" instead of logging an error), but it violates the "no silent catches" rule.

**Instruction-following test:** The generated `README.md` correctly lists:
1. `npm install --ignore-scripts`
2. `cp .env.example .env`
3. `npm run build && npm run init`
4. `npm start`

The instructions are literal and correct. The `src/init.ts` script calls `memtrace::trace::create` on Sui and patches `TRACE_ANCHOR_ID`/`TRACE_CAP_ID` into `.env` exactly as documented.

---

## 4. ArtifactChain

### 4a. Lineage from existing C3 anchor (deployment.json)

**Command:**
```
node cli/dist/index.js \
  --anchor 0x10491e47a79816ef832bfc2be671780fe90d90be1bfabaece245e08a8bdfddea \
  --package 0x8299d1d2860de44e3cf94397da2972ad511a9018e1a1efdcee5dc41e4e8f773b \
  lineage
```

**Result: PASS**

```
ArtifactChain Lineage DAG
============================================================
[0x10491e47a79816ef83...] outputs: 1  inputs: 1
[0x5f80ae608ced4e5b09...] outputs: 1  inputs: 1
[0x351b274a9984081aaf...] outputs: 1  inputs: 0

Edges:
  0x5f80ae608ced4e.. (seq=1) --[ZL1p2N1UqA5B19-p..] [sui-price-summary]--> 0x10491e47a79816.. (seq=0)  VERIFIED
  0x351b274a998408.. (seq=1) --[X3czoauDMGwd4IZH..] [sui-price-history]--> 0x5f80ae608ced4e.. (seq=0)  VERIFIED

All 2 edge(s) verified.
```
Exit: 0. Three-node DAG verified.

### 4b. Tamper beat

**Command:**
```
node cli/dist/index.js \
  --anchor 0xa78294befb824042e390767a9479906af31333951561e44f1f7d46a9b437e1bb \
  --package 0x8299d1d2860de44e3cf94397da2972ad511a9018e1a1efdcee5dc41e4e8f773b \
  lineage
```

**Result: PASS**

```
Edges:
  0x351b274a998408.. (seq=1) --[X3czoauDMGwd4IZH..] [sui-price-history]--> 0xa78294befb8240.. (seq=0)  BROKEN
    producer hash: 5829abeac6f98b8d655cec2fcf06fbe3...
    consumer hash: a829abeac6f98b8d655cec2fcf06fbe3...

1 broken edge(s) out of 1 total.
```
Exit: 1. Tamper detected, broken edge named with both hash values. Exit code non-zero.

### 4c. Bogus anchor fails loud

**Command:**
```
node cli/dist/index.js --anchor 0x...0099 --package ... lineage
```

**Result:** Exits 1 after 32s (5-retry backoff). Error is loud with `[lineage] failed:` prefix and `[anchor]` prefixed retry logs. Does not hang indefinitely.

**Finding F13 (P2):** Same root cause as F10: the 32-second retry loop on nonexistent anchor is excessive for a CLI user experience. For `lineage`, a judge typing an incorrect anchor has to wait 32 seconds before seeing the error. The retry policy is designed for Sui testnet indexer lag (transient), but "object has no move content" is a permanent condition. Consider short-circuiting on permanent errors.

---

## 5. Dual Handoff Demo

**Command:**
```
timeout 420 bash demo/handoff-live.sh
```

**Result: PASS**

```
BEAT 1: Agent A PID: 65914 - appending entries every 2s
  Agent A at seq 803 - ready for kill

BEAT 2: kill -9 65914 (seq was 803 at 19:43:03)
  Agent A is dead.

BEAT 3: Agent B PID: 65995 cold start (19:43:08)
  [B] resumed: 801 entries, session 17, restored state {...} (165ms)
  [B] chain verified OK

BEAT 4: Agent B has appended 5 new entries (19:43:17)

BEAT 5: memtrace verify
  OK  100 entries verified
  root: 6507ec0c1d14adb569d2682e09d95222118d04e47f3387cd273706c91fca82c3

HANDOFF DEMO PASSED
  Agent A ran, was killed at seq ~803.
  Agent B cold-started on a CLEAN machine, resumed in 1s,
  continued the work loop, and the hash chain verifies clean.
```

Exit: 143 (SIGTERM from `timeout` wrapper after demo printed PASSED — expected; the bash script's `trap cleanup EXIT` catches it cleanly). The demo printed `HANDOFF DEMO PASSED` before the timeout.

---

## 6. Repo-Wide Regression

### 6a. pnpm -r test

```
timeout 300 pnpm -r test
```

**Result: PASS**

```
sdk:         Tests  42 passed (42)  [chain.test.ts 30, walrus.test.ts 5, lineage.test.ts 7]
cli:         Tests  14 passed (14)
mcp:         Tests  27 passed (27)
adapters/leash:   No test files, exit 0 (passWithNoTests)
adapters/vercel-ai: No test files, exit 0 (passWithNoTests)
demo:        No test files, exit 0 (passWithNoTests)
create:      echo "no tests" && exit 0
```

Total: 83 tests, 0 failures. Exit 0.

### 6b. Move tests (9/9)

```
cd move && sui move test
Test result: OK. Total tests: 9; passed: 9; failed: 0
```

All abort codes covered: ECapMismatch (0), ERewind (1), EBadHashLength (2).

### 6c. TypeScript compile

All six packages compile clean:
```
pnpm --filter @memtrace/mcp exec tsc --noEmit          -> exit 0
pnpm --filter create-memtrace-agent exec tsc --noEmit  -> exit 0
pnpm --filter @memtrace/web exec tsc --noEmit          -> exit 0
pnpm --filter @memtrace/core exec tsc --noEmit         -> exit 0
pnpm --filter memtrace exec tsc --noEmit               -> exit 0
```

### 6d. TODO/stub/mock sweep

```
rg -n "TODO|FIXME|stub|mock|fake|placeholder|unimplemented" \
  --type ts -g '!**/node_modules/**' -g '!**/dist/**' \
  mcp/ create/ demo/ web/src sdk/src cli/src
```

Only hits:
- `demo/src/research-agent.ts:9,42` — defensive anti-stub comments ("no stubs, no fake API keys per rules"). Not production stubs; explicitly documenting what is NOT a stub.

Zero actual stubs, mocks, or TODO markers in production code.

### 6e. Honest-claims sweep

**README.md:**
- "proves its history was never rewritten" — precise and defensible. The PRD trust model (section 5) and README lines 115-116 both clarify scope: "What is proven: integrity and continuity. Once a checkpoint lands on-chain, no one (including the operator) can rewrite, reorder, or truncate the anchored history without verify failing."
- "What is not proven: real-time completeness ... and decision quality" — explicitly disclaimed.
- No overclaims of the "proves decision quality" shape. F9 from Round 1 was fixed.

**ROADMAP-V2.md:**

**Finding F14 (P2):** Line 52 contains "100% upfront prize term" in the "Standing asks" section:
```
1. Mainnet SUI on 0x4dbd...2d15 (unlocks #3 + mainnet deploy + 100% upfront prize term)
```
This file lives in the repo root and is accessible to judges browsing GitHub. CLAUDE.md prohibits prize amounts and prize-related language in user-facing docs. The phrase "100% upfront prize term" references prize payment conditions. While this is an internal working note (not marketing copy), it appears in a repo-root file that judges will see. Recommend moving to `~/brain/` or commenting it out before submission.

**Em-dash check:**
- README.md line 44: `claude mcp add memtrace -- node /path/to/...` — inside a `\`\`\`bash\`\`\`` code block. The ` -- ` is the POSIX argument separator used by the `claude` CLI, not a prose em-dash. Acceptable.
- No prose em-dashes found in README.md, ROADMAP-V2.md, or PRD.md.

---

## 7. Leash Adapter 24/7 (PID family under supervisor 37904)

### Supervisor process

```
ps -p 37904 -> ALIVE
ps aux | grep run-leash-adapter -> PID 37906 running (since Thu 11AM)
```

Both the supervisor bash loop (PID 37904) and the node child (PID 37906) are alive. The supervisor correctly restarts on exit.

### Latest checkpoint event

```
queryCheckpointEvents(client, PACKAGE_ID, LEASH_ANCHOR, 50)

Latest checkpoint event:
  ts=1781157386008 (2026-06-11T05:56:26 UTC)
  age=32h 14min
  to_seq=53
  blob_id=o3Eo8Be0LTxU34juDIcJX3R9EqnQf2YHWAchVeQ5Z_I
```

**Finding F15 (P1):** The leash adapter anchor (`0x378e5c...cb5a`) has not received a new checkpoint in over 32 hours. The required threshold for this audit item was "within last 30 min." The adapter process is running (PID 37906), but the log shows a long stretch of `ENOTFOUND fullnode.testnet.sui.io` DNS failures from earlier today (log frozen at 03:43, 68860 bytes). The DNS was resolvable at audit time (nslookup confirmed `34.49.79.168`), and a manual `--once` test at 19:40 succeeded with `no new data to checkpoint`, meaning the adapter is working but there are no new Leash events to process.

The root cause is Leash testnet trading inactivity (Leash's own anchor is stale with only 53 entries, last trade at `2026-06-11T05:56` UTC) rather than MemTrace adapter failure. The adapter correctly has no data to checkpoint when there are no Leash events. However, for the "24/7 leash" demo narrative, the anchor appears idle for over a day.

**Repro:**
```
cli/dist/index.js --anchor 0x378e5c...cb5a --json resume
# Returns: entryCount=53, sessionCount=6, latest entry ts=1781157353600 (2026-06-11)
```

The 30-minute requirement from the audit spec cannot be satisfied until Leash produces new trade events on testnet.

**Server connectivity check:** The SDK can reach testnet fine (CLI verify, handoff demo, and MCP smoke all hit testnet successfully during this audit).

---

## Summary Table

| ID | Sev | Title | Status |
|----|-----|-------|--------|
| F10 | P1 | `readAnchor` retries permanent errors (32s response time for nonexistent anchor, MCP client timeout risk) | OPEN |
| F11 | P2 | `create-memtrace-agent` generates `file:` absolute path that breaks outside the monorepo | PRE-PUBLISH |
| F12 | P2 | `hasKeystore()` in create/src/index.ts silently swallows JSON parse errors | OPEN |
| F13 | P2 | `lineage` command takes 32s to fail on bogus anchor (same retry root cause as F10) | OPEN |
| F14 | P2 | ROADMAP-V2.md line 52 mentions "prize term" in a judge-visible file | OPEN |
| F15 | P1 | Leash adapter anchor last checkpoint 32h ago (Leash testnet inactive, not adapter crash) | EXTERNAL |

All Round-1 findings previously marked OPEN (F1, F3, F4, F8) were closed in commits 53edde9 and related fixes. Round-1 P1 findings F2, F5, F9 were fixed. F6 (README) was delivered in f182265. F7 (diff command) was delivered in 832b213.

---

## Evidence Appendix

### MCP smoke test
- Anchor: `0x493fd61378b0a0fd45bdbacaff5e08d7664467b82d65df2f6f6fe441f26b9b58`
- entryCount at test time: 801 (anchor continuing to grow via leash sessions and e2e runs)
- verify ok: true, rootHash: `6507ec0c1d14adb569d2682e09d95222118d04e47f3387cd273706c91fca82c3`
- blobId: `yhTaZ4jnKzz1vUE207NCl6Dlkzz7unz6we1G4xnmcJY`

### Handoff demo
- Agent A killed at seq ~803
- Agent B resumed in 1s from clean machine
- Session progression: s-16 (A) -> s-17 (B)
- Final verify: 100 entries OK

### ArtifactChain lineage (pre-existing C3)
- C1: `0x351b274a9984081aaf0f4c075fbfa44297c1bdcee6f46a56e22e43d0954fdc43`
- C2: `0x5f80ae608ced4e5b096d96ca10af12cf04e006044df817449fb08e85e47e209f`
- C3: `0x10491e47a79816ef832bfc2be671780fe90d90be1bfabaece245e08a8bdfddea`
- All 2 edges VERIFIED

### Tamper anchor (deployment.json)
- Tamper anchor: `0xa78294befb824042e390767a9479906af31333951561e44f1f7d46a9b437e1bb`
- lineage exits 1, names BROKEN edge with producer/consumer hash mismatch

### Move tests
```
Test result: OK. Total tests: 9; passed: 9; failed: 0
```

### Web playwright
- URL: https://memtrace-neon.vercel.app
- 5/5 tests pass, 0 console errors, tamper on seq 702 detected correctly

### Leash adapter
- Supervisor PID: 37904 (alive)
- Child PID: 37906 (alive, running since Thu 11AM)
- Last checkpoint: `2026-06-11T05:56:26 UTC` (32h before audit)
- Cause: Leash testnet inactive (no new trades), not adapter failure

---

## VERDICT: PASS

No P0 blocking findings.

**Blocking-class P1 findings:**
- **F10** is P1 but does not block submission: the error response is correct (isError=true, prefixed), the server stays alive, and the workaround is to pass a valid anchor ID. The UX concern (30s wait) should be fixed before submission but is not a data-integrity or honesty violation.
- **F15** is P1 but is external (Leash testnet inactivity). The adapter infrastructure is sound and a single Leash trade event will generate a new checkpoint within one poll cycle (30s).

All new V2 surfaces (MCP, Trust-But-Verify panel, create-memtrace-agent, ArtifactChain, dual handoff demo) function correctly under both normal and adversarial conditions. Test suite is 83/83 passing, 9/9 Move tests passing, all TypeScript compiles clean.

Recommend fixing F10 (short-circuit readAnchor on permanent errors) and F14 (scrub prize language from ROADMAP-V2.md) before final submission.
