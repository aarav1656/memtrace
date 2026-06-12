# MemTrace V2 roadmap: the podium push

Output of a 9-agent ideation + judging workflow (6 lenses, 35 deduped candidates, 3-judge panel using handbook criteria). 2026-06-12. Build window left: 7 days (Jun 12-19 build, Jun 20-21 polish + submit).

## Panel consensus (features all 3 judges put in their top 3)

### 1. MemTrace MCP Server (1.5 days) - BUILD FIRST
One MCP server (`@memtrace/mcp`) exposing the existing SDK as native tools: `memtrace_log`, `memtrace_show`, `memtrace_verify`, `memtrace_resume`, `memtrace_append`, `memtrace_checkpoint`. Any Claude Desktop, Claude Code, Cursor, or Windsurf user adds one config line and their coding agent gains verifiable Walrus-backed memory.
Why it wins: judges can install it themselves during judging week; hits the brief's "integrations/tooling to adopt Walrus in agentic systems" bucket harder than anything else; the adoption story no raw-wrapper competitor matches. Mysten judge and DevRel judge both ranked it; VC judge called it the moat.

### 2. Trust-But-Verify Button (0.5 days) - SHIP TODAY
In the web replay: a "tamper with this trace" panel where the JUDGE picks any entry, edits its body in the browser, and watches verification fail naming the exact seq, then resets to the real data and watches it pass. Self-service proof, zero trust in the presenter.
Why it wins: highest effort-adjusted score on the board (judge quote: "ship this today"). The single most memorable 30 seconds for a non-technical judge. Builds on existing VerifyPanel.

### 3. MemWal Bridge + Cross-Session Recall (1 day, GATED on mainnet SUI funding)
PRD Phase 5 as planned: `remember/recall` through MemWal, demo line "agent recalls a lesson from three sessions ago". Mysten judge's literal #1 pick ("literal track success criterion, highest-value item once unblocked").
Gate: fund mainnet address, run `spikes/memwal/spike.mjs`, then 1 day of work.

## Strong seconds (2 of 3 judges)

### 4. Live Dual-Agent Handoff (0.5 days)
Stage the existing handoff demo as theater: split-screen, agent A trading live, killed on camera, agent B on a "different machine" (clean dir) resumes with A's position and context inside 30 seconds. Product judge's #2. Mostly scripting + recording polish on demo/handoff.sh.

### 5. create-memtrace-agent (1 day)
`npx create-memtrace-agent my-agent`: scaffolds a working traced agent (anchor creation, .env template, withMemTrace example, README) that has a live Walrus trace in under 5 minutes. DevRel judge's #3: the on-stage onboarding story ("zero to verifiable memory in one command").

### 6. ArtifactChain lineage (2 days, stretch)
New `artifact` entry kind + `memtrace lineage` CLI: blob in, blob out, verified provenance DAG across a 3-stage agent pipeline (collector, analyzer, reporter). Hits the brief's artifact-workflows bucket verbatim; no Move changes. Pick this over TraceSwarm (judges flagged TraceSwarm's polling latency hack).

## Kill list (panel consensus, do NOT build)
- Trace Fork / lineage forking: needs Move redeploy, narrative over substance
- Dual-Sign co-authorization: novel but compliance-shaped, wrong audience
- Cross-Agent Memory Relay: double-blocked on MemWal + design
- Diff Digest weekly reports: 2.5 days for a scheduler, low wow
- TraceSwarm subscribe(): polling-latency demo hack flagged by DevRel judge
- Seal Gate: split verdict, 2.5 days, defer to post-hackathon

## Schedule (7 build days)

| Day | Ship |
|-----|------|
| Jun 12 | Trust-But-Verify button live on Vercel; MCP server started |
| Jun 13 | MCP server done + tested in Claude Code; dual-agent handoff demo recorded |
| Jun 14 | create-memtrace-agent published; MemWal bridge IF funded |
| Jun 15-16 | ArtifactChain (artifact kind, lineage CLI, 3-stage pipeline demo) |
| Jun 17 | Mainnet deploy (package + anchor); metrics snapshot; audit round 2 |
| Jun 18 | Demo video recorded; README v2 with MCP quickstart at top |
| Jun 19 | Submission draft; buffer |
| Jun 20-21 | Final polish, submit |

## Standing asks (user)
1. Mainnet SUI on 0x4dbd...2d15 (unlocks #3 and the mainnet deploy required for shortlisting strength)
2. OPENROUTER_API_KEY in .env (demo research agent goes live)
