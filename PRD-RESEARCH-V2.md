# MemTrace PRD-RESEARCH-V2: the novelty layer

Research-backed addendum to PRD.md. Date 2026-06-16. Walrus track, Sui Overflow 2026.

This document does not restate the P0 product (hash chain, TraceAnchor, crash-resume, CLI, MCP server, web replay, MemWal bridge, ArtifactChain lineage, dual-agent handoff). Those are specified in PRD.md and ROADMAP-V2.md and are treated here as the built or in-flight baseline. This document specifies the NEXT tier of features, chosen against a live competitive scan, that move MemTrace from "best-in-class verifiable log" to "the accountability primitive only Sui can host."

## 1. Thesis, sharpened by the research

Every shipped competitor in agent memory stops at one of two layers: semantic recall (MemWal, OpenTusk, Mem0, Zep, Mnemos) or point-in-time existence proofs (Clude's Solana memos, Talus's game-end batch logs, Lethe's blob pointers). None of them prove the one property auditors and counterparties actually need: that an agent's decision history is a continuous, ordered, untamperable chain whose integrity any third party can check without the operator's cooperation. MemTrace already owns that property. The research shows the open ground beyond it is composition: Sui is the only environment where the integrity log, the threshold-decrypt policy (Seal), the hardware attestation of the writing process (Nautilus), the storage layer (Walrus), and the economic dispute mechanism can all settle in a single atomic PTB. On EVM or Solana each of those is a separate network with no atomicity. The winning move is to make MemTrace the layer that binds them: a tamper-evident decision log that can be privately auditable (Seal over ciphertext, verify still passes), process-attested (Nautilus checkpoint), economically disputable (bond-gated decrypt), and publicly ranked (a shared leaderboard object) without ever trusting the operator. That is Sui's structural answer to ERC-8004, grounded in verifiable history rather than stake, and it exists nowhere else.

## 2. Competitive landscape

| Project | Chain / Stack | Has integrity chain | On-chain root commit | Crash-resume | Private+verifiable | Process attestation | Public verifiable leaderboard | Source |
|---------|--------------|:-:|:-:|:-:|:-:|:-:|:-:|--------|
| Lethe (vowctminibro/lethe) | Sui + Walrus + Seal | no | no | no | encrypts memories, no ordered chain | no | no | github.com/vowctminibro/lethe (2026-06-16) |
| Mnemos (echoai-app/Mnemos) | Walrus, no Move | no | no | no | no | no | no | github.com/echoai-app/Mnemos (2026-06-16) |
| MemWal (MystenLabs/MemWal) | Sui + Walrus | no | no | no | encrypt via relayer | no | no | github.com/MystenLabs/MemWal + docs.wal.app (2026-06-16) |
| Talus Protocol | Sui mainnet | batch at game-end, not append | per-game proof | no | no | no | no | blog.talus.network v1.0 release (2026-06-16) |
| TRION (dev-analyshd/trion-sui) | Sui, indexer | no (derived score) | oracle signal | no | no | no | behavioral score, not history | github.com/dev-analyshd/trion-sui (2026-06-16) |
| TradeArena (tamago-labs) | Sui + Walrus | no | no | no | no | no | PnL only, no history audit | github.com/tamago-labs/tradearena-cc + walrus haulout winners 2025 |
| OpenTusk | Sui + Walrus + Seal | no (file vault) | ownership only | no | file-level encrypt | no | no | opentusk.ai + x.com/opentusk/status/2054582828675830201 |
| OpenFang (RightNow-AI) | local disk only | SHA-256 Merkle chain | no anchor | no | no | no | no | github.com/RightNow-AI/openfang |
| Recall Network | Base IPC subnet | no (content-addressed only) | bucket exists | no | no | no | no | messari.io/project/recall-network + github.com/recallnet/ipc |
| Clude (cludwtf/cludbot) | Solana memos | no prev-hash link | per-memo existence | no | private namespaces | no | no | colosseum.com/agent-hackathon/projects/clude + clude.io |
| Autonolas | multi-chain EVM | no | code-hash registry only | no | no | no | service registry, not decisions | github.com/valory-xyz/autonolas-registries |
| ERC-8004 | Ethereum | no | identity+reputation reg | no | no | validation via stake/zkML/TEE | reputation by stake | eips.ethereum.org/EIPS/eip-8004 |
| Lagrange DeepProve / EZKL | proof systems | no (single inference) | proof receipt | no | hides weights | proves model not sequence | no | lagrange.dev/blog/deepprove-1 + github.com/zkonduit/ezkl |
| Phala dstack | Intel TDX + EVM | RTMR3 boot chain only | KmsAuth measurements | no | confidential VM | proves boot env, not decisions | no | github.com/Dstack-TEE/dstack + docs.phala.com |
| **MemTrace** | **Sui + Walrus + Seal + Nautilus** | **blake2b-256 append chain** | **cap-gated monotonic TraceAnchor** | **spill + resume from any host** | **Seal over ciphertext, verify preserved** | **Nautilus-attested checkpoint** | **AgentLeaderboard shared object** | this PRD |

Reading: the entire right half of that table is empty for every competitor. Each row below is a feature that fills one of those columns and cites the finding that proves it is open ground.

## 3. Novel features, ranked

Effort is in builder-days, nothing over 3. Each leans on a Sui primitive that the cited competitor cannot replicate on their stack.

### 1. Seal-gated trace segments with verify-over-ciphertext (the privacy unlock)
Encrypt each Walrus JSONL segment under a Seal threshold-encryption allowlist policy (owner key + a named auditor key) before publish. The hash chain is computed over the ciphertext bytes, so `memtrace verify` still proves chain integrity and the on-chain root still matches without anyone decrypting anything. The TraceAnchor stores the Seal policy ID alongside the blob ID. An auditor holding the policy-granted key can decrypt a specific session window on demand, with no operator veto, enforced in Move.
- Sui primitive: Seal threshold encryption + Move allowlist policy + Walrus, all in one execution environment.
- Why alpha: Lethe applies Seal to individual memories but has no ordered hash-chained log to preserve verification over; OpenTusk's Seal is file-level vault encryption, not per-segment audit gating; on EVM this needs Lit Protocol (centralized committee) + IPFS + a Solidity policy contract, three systems with no atomic composability (lens-3 finding "Seal on Walrus", lens-2 finding "Seal (Sui) + Walrus"). No project has applied Seal to an ordered hash-chained audit log where verification survives over ciphertext.
- Effort: 3 days.
- Demo moment: a private trace whose bodies are unreadable on the Walrus aggregator; `memtrace verify` still goes green against the on-chain root; then the auditor key decrypts exactly session 7 and nothing else, live.

### 2. Nautilus-attested checkpoint (`kind: attestation`)
Add an `attestation` entry kind with body `{ enclaveHash, pcrs, nonce, modelId }`. A Nautilus TEE enclave runs the `checkpoint()` call; a single Sui PTB atomically (a) verifies the Nautilus attestation in a Move call and (b) advances the monotonic TraceAnchor to the new seq. The hash chain proves the log was not edited after writing; the attestation proves the agent binary that wrote it was the declared, unmodified code. Attestations are interspersed with decision entries in one verifiable timeline.
- Sui primitive: Nautilus on-chain attestation verification + PTB atomicity with `trace::checkpoint`.
- Why alpha: Phala dstack attests the boot environment but offers no per-decision log or third-party replay; DeepProve proves a single inference, not an unbroken causal sequence, and has no storage layer; on Phala/EVM the attestation and the log advance are two systems with no atomicity (lens-2 findings "Phala/dstack" and "Lagrange DeepProve", lens-3 finding "Walrus Nautilus"). The combined "log integrity + process integrity in one atomic tx" exists nowhere.
- Effort: 3 days (ship the entry kind + PTB wiring; mark full enclave hosting as a clearly scoped follow-on if Nautilus testnet capacity is the gate).
- Demo moment: the timeline shows an `attestation` entry every N checkpoints; click it, see the enclave measurement that the Move call verified in the same transaction that moved the chain forward.

### 3. AgentLeaderboard shared object (Sui's answer to ERC-8004)
A single shared Move object that reads public TraceAnchor stats (entry_count, session_count, verified-checkpoint count, error-rate and avg-confidence derived from public trace bodies) across many anchors and ranks agents by activity consistency and verification success rate. Any agent opts in by pointing its anchor at the leaderboard at `init`; scores are derived purely from public on-chain data, no registration server, no trust. A `/leaderboard` page on the web app enumerates anchors via Checkpoint events and offers a one-click verify per row.
- Sui primitive: shared-object model lets any anchor opt in and makes anchor enumeration cheap via event queries (vs EVM log scanning).
- Why alpha: ERC-8004 reputation is stake-based and Ethereum-only with no Sui equivalent; CertiK Skynet and Bittensor score on security and inference, not on verifiable decision history; TradeArena and Wallet V rank on PnL/outcomes with no link from a trade to the reasoning that produced it (lens-1 finding "ERC-8004", lens-3 finding "Agent leaderboard / on-chain reputation", lens-2 finding "Wallet V / Hyperliquid"). Ranking agents by tamper-evident decision history is a net-new primitive on any chain.
- Effort: 2 days (one Move object, one event indexer, one page; raw data already exists in anchors).
- Demo moment: open the leaderboard URL unprompted; MemTrace's own live Leash anchor sits at the top with real stats; click verify on any row and the chain animates green.

### 4. OpenFang stdin bridge (`--format openfang`) (the distribution wedge)
Extend the already-specced `memtrace checkpoint --stdin` with a `--format openfang` flag that accepts OpenFang's action-type enum (tool calls, file writes, shell execs, secret access) and maps each to a MemTrace entry kind. Any OpenFang-instrumented Rust or Python agent pipes its local SHA-256 hash-chained JSONL into Walrus anchoring with one command, zero framework changes. Framing: bring your own hash chain to Walrus.
- Sui primitive: Walrus blob persistence + Sui anchor as the cloud backend for an existing local-only chain.
- Why alpha: OpenFang (17.6k stars) implements a local Merkle audit chain with no blockchain anchor, no distributed storage, and no public verifiability without operator cooperation; this turns MemTrace into the anchoring backend for the entire Rust/Python agent-OS ecosystem rather than competing with it (lens-2 finding "OpenFang"). It is a distribution lever competitors cannot pull because none of them publish a generic stdin ingest.
- Effort: 1 day.
- Demo moment: pipe a real OpenFang log into `memtrace checkpoint --stdin --format openfang`, then `memtrace verify` against the fresh on-chain anchor in front of the judge.

### 5. Dual-proof agreement display
The Leash `ActivityLog.count` on-chain object and the MemTrace `TraceAnchor.entry_count` are two independent proof systems counting the same events. Surface both numbers side by side in the web timeline header and assert they agree (with a visible delta if a checkpoint lags). Two systems converging on the same count is a trust signal no single-system competitor can produce.
- Sui primitive: two independent Sui shared objects read cheaply in one page load.
- Why alpha: every competitor in the table is a single proof system; none can show a second, independently-authored on-chain object agreeing with theirs event-for-event (lens-1 seed "Dual-proof agreement display", supported by lens-2 "Wallet V" gap that outcomes are not linked to decisions). It directly demonstrates the "accountable agents" arc spanning the two tracks.
- Effort: 1 day.
- Demo moment: header reads "Leash on-chain count 1,847, MemTrace anchored count 1,847, in agreement"; judges see two systems corroborate without coordination.

### 6. Confidence-drift watch (`memtrace watch --alert-threshold`)
The decision body already carries `confidence` (0-1). A `memtrace watch --anchor X --alert-threshold 0.3` command tails the live anchor, fetches new segments as Checkpoint events arrive, and fires a webhook when rolling-average confidence drops below threshold. Add a confidence heat-map overlay to the web replay: decision entries under 0.4 render amber, under 0.2 red, so a judge can see at a glance where the agent was uncertain.
- Sui primitive: Checkpoint events as the live tail source; the alert reads a tamper-evident, operator-immutable confidence value.
- Why alpha: Mem0, Zep, and every centralized vendor have no integrity proof, so their confidence values are operator-mutable and an alert off them is unverifiable; MemTrace's confidence comes from an anchored chain the operator cannot retroactively soften (lens-3 seed "Confidence drift alerting", lens-3 finding "Mem0/Zep/LangMem"). A real-time signal from a provably-untampered source is unique.
- Effort: 1.5 days (watch command + heat-map overlay).
- Demo moment: agent confidence sags during a volatile market session; the alert fires; the heat map shows exactly which entries turned red, and they are the same entries anchored on-chain.

### 7. MemWal cross-session lesson injection (`withMemTrace` recall pre-prompt)
After each checkpoint, the adapter calls `remember(summary)` with an LLM-extracted one-line summary of the session's key decisions. On resume, the top-K `recall` results are injected as the first entries of the new session, marked `kind: observation, source: memwal`, and prepended as a system message. The agent gets smarter across sessions with zero retrieval code from the developer, and the recalled context is grounded in a tamper-evident prior decision log rather than a mutable memory vault.
- Sui primitive: MemWal semantic layer sitting on top of MemTrace's anchored chain.
- Why alpha: Mnemos and OpenTusk store curated or encrypted memory with no integrity proof of the underlying decisions; MemWal alone exposes no ordering or provenance; layering recall over a hash-chained log means the recalled lesson is auditable back to the exact anchored decision that produced it (lens-1 findings "Mnemos" and "MemWal", lens-1 seed "MemWal recall injected as system prompt"). Recall grounded in verifiable history beats recall grounded in a vault.
- Effort: 2 days (gated on MemWal mainnet account funding, per PRD open question 1).
- Demo moment: the agent's first action in a new session is "recalling: last time funding flipped negative, reduce size," with a click-through to the anchored entry three sessions back that taught it.

### 8. Pessimistic dispute bond for private traces
A Move entry function `dispute(anchor, bond_coin)` locks a SUI bond and grants the disputer a time-windowed Seal decryption right over a contested session. If the log verifies, the bond returns to the disputer; if verification fails (a real tamper), the bond is slashed to the disputer as a bounty. This pairs with feature 1 to make private traces economically accountable, not just cryptographically.
- Sui primitive: Move-enforced bond escrow + Seal decryption grant in one object lifecycle.
- Why alpha: no EVM or Solana agent-memory project ships an economic accountability mechanism for private logs; doing it elsewhere needs an escrow contract on one chain and a decrypt committee on another with no atomic link (lens-2 seed "Pessimistic dispute bond", building on lens-3 "Seal on Walrus"). It converts "trust me, the encrypted log is honest" into a standing, fundable challenge.
- Effort: 2.5 days (Move function + bond lifecycle + decrypt-grant wiring; depends on feature 1 shipping first).
- Demo moment: a challenger posts a bond against a private trace, decrypts the contested window, the chain verifies, and the bond returns; then against a pre-tampered trace the same flow slashes the bond to the challenger.

## 4. Kill list (obvious-but-weak, do not build)

- **Generic "decision logging on Walrus."** TradeArena already shipped this and placed; without the integrity chain it is undifferentiated and any hundred teams will build it (lens-3 finding "TradeArena").
- **A vector-DB / semantic-recall product.** Mem0, Zep, LangMem, MemWal, OpenTusk, Mnemos, Recall all occupy this lane; competing on recall quality is a losing race against funded incumbents (lens-3 finding "Mem0/Zep/LangMem", lens-1 findings "MemWal", "Mnemos").
- **Re-anchoring as an existence proof (Clude-style memo per memory).** Existence without prev-hash linkage is strictly weaker than what MemTrace already does; rebuilding it adds nothing (lens-2 finding "Clude").
- **An on-chain agent identity/service registry.** Autonolas and ERC-8004 own "who is registered"; MemTrace owns "what did it decide." Building a registry dilutes the wedge (lens-2 finding "Autonolas", lens-1 finding "ERC-8004").
- **Per-decision zkML proof of inference.** DeepProve/EZKL prove a single inference, cost seconds per proof, have no storage layer, and prove the wrong property (one step, not the sequence). Not shippable in-loop and off-thesis (lens-2 finding "Lagrange DeepProve / EZKL").
- **Trace forking / lineage forking, dual-sign co-authorization, TraceSwarm subscribe, weekly Diff Digest.** Already killed by the V1 judge panel: Move redeploys, compliance-shaped audience, polling-latency hacks, low wow for the day cost (ROADMAP-V2 kill list).
- **A new L2 / subnet for agent memory.** Recall Network spent a whole chain on this; Walrus + Sui already give content-addressed storage plus VM-level monotonicity for free (lens-2 finding "Recall Network").

## 5. Highest-EV next build

**Feature 3, the AgentLeaderboard shared object.** It is the best return for the build window for four reasons. First, effort-to-impact: 2 days, and the raw data (entry_count, session_count, verified checkpoints) already exists on every anchor, so it is an indexer and a page, not new core machinery. Second, it is judge-self-serve in the exact way the MCP server was: a judge opens the leaderboard URL during judging week, sees MemTrace's own live Leash anchor ranked with real stats, and clicks verify, all without the presenter. Third, it is provably net-new: the research found no project on any chain that ranks agents by tamper-evident decision history (ERC-8004 ranks by stake, Skynet by security, Wallet V by PnL with no decision linkage), and Sui's shared-object enumeration is what makes it cheap where EVM log scanning makes it painful. Fourth, it converts MemTrace from a developer tool into a public coordination layer, which is the Walrus brief's "multi-agent coordination" bucket answered with the simplest possible shared-object primitive.

Sequence after it: feature 1 (Seal-gated segments) is the deepest single demonstration of Sui-stack depth and the strongest auditor story, and feature 4 (OpenFang bridge) is the cheapest distribution lever; build leaderboard first, then Seal, then the OpenFang bridge as a one-day adoption multiplier. Feature 2 (Nautilus) and feature 8 (dispute bond) are the roadmap-depth signals to name explicitly in the submission even if the enclave hosting or bond lifecycle lands just after the deadline.

Honest scope note: every feature above records and proves integrity, continuity, privacy, and provenance of the log. None of them prove decision quality or real-time completeness, and the docs and demo language must continue to say so.
