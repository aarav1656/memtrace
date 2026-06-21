"use client";

/**
 * AgentsPage.tsx
 * /agents route: discovers all TraceAnchors via Checkpoint events,
 * reads each anchor's live state, shows a leaderboard sorted by reputation score.
 *
 * Reputation is computed from on-chain facts only — every input is independently
 * recomputable from public Sui + Walrus data. See @memtrace/core computeReputation.
 *
 * Data: 100% client-fetched, zero server state, static export compatible.
 * Bounded paging: max 10 pages of Checkpoint events (CLAUDE.md getLogs convention).
 */

import { useState, useEffect, useCallback } from "react";
import { motion, useReducedMotion, type Easing } from "framer-motion";

const EASE_OUT: Easing = "easeOut";
import { discoverAnchors, readAnchorState } from "../lib/sui";
import { fetchSegment } from "../lib/walrus";
import type { AnchorSummary, AnchorState } from "../lib/sui";
import { verifyChain, verifyChainWithRoot, computeReputation } from "@memtrace/core";
import type { TraceEntry, ReputationResult } from "@memtrace/core";
import { suiscanObjectUrl } from "../lib/constants";
import ForkTreePanel from "./ForkTreePanel";

// ─── types ────────────────────────────────────────────────────────────────────

interface AgentRow extends AnchorSummary {
  state: AnchorState | null;
  loadError: string | null;
  reputation: ReputationResult | null;
}

type VerifyStatus =
  | { status: "idle" }
  | { status: "running" }
  | { status: "ok"; elapsed: number; checkedCount: number }
  | { status: "fail"; reason: string; elapsed: number };

// ─── helpers ──────────────────────────────────────────────────────────────────

function ageLabel(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60_000);
  if (mins < 2) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function truncAddr(s: string, n = 6): string {
  if (!s || s.length <= n * 2 + 3) return s;
  return `${s.slice(0, n + 2)}…${s.slice(-n)}`;
}

function scoreColor(score: number): string {
  if (score >= 75) return "text-emerald-400";
  if (score >= 50) return "text-blue-400";
  if (score >= 25) return "text-amber-400";
  return "text-muted";
}

// ─── VerifyButton ─────────────────────────────────────────────────────────────

function VerifyButton({ row }: { row: AgentRow }) {
  const [status, setStatus] = useState<VerifyStatus>({ status: "idle" });

  const runVerify = useCallback(async () => {
    if (!row.state) return;
    setStatus({ status: "running" });
    const start = Date.now();

    try {
      const entries: TraceEntry[] = await fetchSegment(row.state.latestBlobId);
      if (entries.length === 0) {
        setStatus({
          status: "fail",
          reason: "No entries in latest blob",
          elapsed: Date.now() - start,
        });
        return;
      }

      const chainResult = verifyChain(entries);
      if (!chainResult.ok) {
        setStatus({
          status: "fail",
          reason: chainResult.reason ?? "hash mismatch",
          elapsed: Date.now() - start,
        });
        return;
      }

      if (row.state.rootHash) {
        const rootResult = verifyChainWithRoot(entries, row.state.rootHash);
        if (!rootResult.ok) {
          setStatus({
            status: "fail",
            reason: rootResult.reason ?? "root hash mismatch with on-chain anchor",
            elapsed: Date.now() - start,
          });
          return;
        }
      }

      setStatus({
        status: "ok",
        elapsed: Date.now() - start,
        checkedCount: entries.length,
      });
    } catch (err) {
      console.error("[AgentsPage] verify failed:", err);
      setStatus({
        status: "fail",
        reason: String(err),
        elapsed: Date.now() - start,
      });
    }
  }, [row.state]);

  const reset = useCallback(() => setStatus({ status: "idle" }), []);

  if (status.status === "idle") {
    return (
      <button
        onClick={runVerify}
        disabled={!row.state}
        className={`px-3 py-1.5 rounded text-xs font-medium border transition-all duration-150 ${
          row.state
            ? "bg-accent/10 text-accent-hi border-accent/20 hover:bg-accent/20 hover:border-accent/40 cursor-pointer"
            : "bg-white/[0.02] text-muted border-white/[0.06] cursor-not-allowed"
        }`}
      >
        Verify
      </button>
    );
  }

  if (status.status === "running") {
    return (
      <span className="text-xs font-mono text-muted animate-pulse">
        checking…
      </span>
    );
  }

  if (status.status === "ok") {
    return (
      <button
        onClick={reset}
        className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium bg-success/10 text-success border border-success/20 hover:bg-success/20 cursor-pointer"
        title={`${status.checkedCount} entries verified in ${status.elapsed}ms. Click to reset.`}
      >
        <span className="w-1.5 h-1.5 rounded-full bg-success shrink-0" />
        verified
      </button>
    );
  }

  // fail
  return (
    <button
      onClick={reset}
      className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium bg-danger/10 text-danger border border-danger/20 hover:bg-danger/20 cursor-pointer"
      title={`${status.reason} (${status.elapsed}ms). Click to reset.`}
    >
      <span className="w-1.5 h-1.5 rounded-full bg-danger shrink-0" />
      tampered
    </button>
  );
}

// ─── ReputationBadge + breakdown popover ──────────────────────────────────────

function ReputationBadge({ row }: { row: AgentRow }) {
  const [open, setOpen] = useState(false);
  const rep = row.reputation;

  if (!rep) {
    return <span className="font-mono text-xs text-muted/40 animate-pulse">…</span>;
  }

  return (
    <div className="relative flex justify-end">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1.5 cursor-pointer group"
        title="Click to see score breakdown"
        aria-expanded={open}
      >
        {/* Live / stale dot */}
        <span
          className={`w-2 h-2 rounded-full shrink-0 ${
            rep.isLive ? "bg-emerald-400 animate-pulse" : "bg-white/20"
          }`}
          title={rep.isLive ? "live (checkpoint < 1h)" : "stale (checkpoint > 1h)"}
        />
        <span className={`font-mono text-sm font-semibold tabular-nums ${scoreColor(rep.score)}`}>
          {rep.score}
        </span>
        <span className="text-muted/40 text-xs group-hover:text-muted transition-colors">▾</span>
      </button>

      {open && (
        <div
          className="absolute right-0 top-8 z-50 w-72 bg-[#111] border border-white/10 rounded-xl p-4 shadow-2xl text-xs"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between mb-3">
            <span className="text-fg/70 font-medium">Score Breakdown</span>
            <button
              onClick={() => setOpen(false)}
              className="text-muted hover:text-fg transition-colors text-base leading-none"
            >
              ×
            </button>
          </div>

          <div className="space-y-2">
            <BreakdownRow
              label="Entries (max 40)"
              value={rep.breakdown.entryScore}
              max={40}
              detail={`${row.state?.entryCount ?? "?"} entries / 1000 cap`}
            />
            <BreakdownRow
              label="Checkpoints (max 25)"
              value={rep.breakdown.checkpointScore}
              max={25}
              detail={`${row.checkpointCount} checkpoints / 20 cap`}
            />
            <BreakdownRow
              label="Sessions (max 15)"
              value={rep.breakdown.sessionScore}
              max={15}
              detail={`${row.state?.sessionCount ?? "?"} sessions / 10 cap`}
            />
            <BreakdownRow
              label="Recency (max 15)"
              value={rep.breakdown.recencyScore}
              max={15}
              detail={
                rep.isLive
                  ? "live (< 1h)"
                  : rep.ageHours >= 0
                  ? `${rep.ageHours.toFixed(1)}h ago`
                  : "no checkpoints"
              }
            />
            <BreakdownRow
              label="Chain integrity (max 5)"
              value={rep.breakdown.integrityScore}
              max={5}
              detail={rep.breakdown.integrityScore === 5 ? "clean" : "not verified"}
            />
          </div>

          <div className="mt-3 pt-3 border-t border-white/[0.06] flex items-center justify-between">
            <span className="text-fg/50 font-medium">Total</span>
            <span className={`font-mono font-bold text-base ${scoreColor(rep.score)}`}>
              {rep.score} / 100
            </span>
          </div>

          <p className="mt-3 text-muted/50 leading-relaxed text-[10px]">
            Every input is recomputable from public data:{" "}
            <code className="font-mono">sui_getObject</code> for entry/session counts,{" "}
            Checkpoint events for checkpoint count + recency,{" "}
            Walrus blob for chain integrity. No server involved.
          </p>
        </div>
      )}
    </div>
  );
}

function BreakdownRow({
  label,
  value,
  max,
  detail,
}: {
  label: string;
  value: number;
  max: number;
  detail: string;
}) {
  const pct = Math.min((value / max) * 100, 100);
  return (
    <div>
      <div className="flex items-center justify-between mb-0.5">
        <span className="text-muted/70">{label}</span>
        <span className="font-mono tabular-nums text-fg/70">
          {value.toFixed(1)} <span className="text-muted/40">/ {max}</span>
        </span>
      </div>
      <div className="h-1.5 bg-white/[0.05] rounded-full overflow-hidden">
        <div
          className="h-full bg-accent/60 rounded-full transition-all duration-500"
          style={{ width: `${pct}%` }}
        />
      </div>
      <div className="text-muted/40 mt-0.5">{detail}</div>
    </div>
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────

export default function AgentsPage() {
  const prefersReduced = useReducedMotion();
  const [rows, setRows] = useState<AgentRow[]>([]);
  const [discovering, setDiscovering] = useState(true);
  const [discoverError, setDiscoverError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        setDiscovering(true);
        setDiscoverError(null);

        const summaries = await discoverAnchors(10);
        if (cancelled) return;

        const initialRows: AgentRow[] = summaries.map((s) => ({
          ...s,
          state: null,
          loadError: null,
          reputation: null,
        }));

        setRows(initialRows);
        setDiscovering(false);

        // Load each anchor's live state + compute reputation in parallel
        await Promise.all(
          summaries.map(async (summary) => {
            try {
              const state = await readAnchorState(summary.anchorId);
              if (cancelled) return;

              // Compute chain integrity by fetching the latest blob
              let chainIntegrityClean = false;
              try {
                if (state.latestBlobId) {
                  const entries = await fetchSegment(state.latestBlobId);
                  const chainResult = verifyChain(entries);
                  chainIntegrityClean = chainResult.ok;
                }
              } catch (verifyErr) {
                console.error(
                  `[AgentsPage] chain verify failed for ${summary.anchorId}:`,
                  verifyErr
                );
              }

              const reputation = computeReputation({
                entryCount: state.entryCount,
                checkpointCount: summary.checkpointCount,
                sessionCount: state.sessionCount,
                latestCheckpointMs: summary.latestCheckpointTs,
                chainIntegrityClean,
              });

              if (cancelled) return;

              // Match the row by anchorId, NOT by positional index. The array is
              // re-sorted on every write below, so the captured `idx` no longer
              // maps to this anchor once earlier tasks have reordered the array.
              // Writing by index here corrupted rows (e.g. the showcase anchor
              // rendered the leash-adapter's entry/session counts).
              setRows((prev) => {
                const next = prev.map((r) =>
                  r.anchorId === summary.anchorId
                    ? { ...r, state, loadError: null, reputation }
                    : r
                );
                // Sort by reputation score desc, then entryCount desc as tiebreaker
                next.sort((a, b) => {
                  const aScore = a.reputation?.score ?? -1;
                  const bScore = b.reputation?.score ?? -1;
                  if (bScore !== aScore) return bScore - aScore;
                  return (b.state?.entryCount ?? 0) - (a.state?.entryCount ?? 0);
                });
                return next;
              });
            } catch (err) {
              console.error(`[AgentsPage] readAnchorState failed for ${summary.anchorId}:`, err);
              if (cancelled) return;
              setRows((prev) =>
                prev.map((r) =>
                  r.anchorId === summary.anchorId
                    ? { ...r, state: null, loadError: String(err), reputation: null }
                    : r
                )
              );
            }
          })
        );
      } catch (err) {
        console.error("[AgentsPage] discoverAnchors failed:", err);
        if (!cancelled) {
          setDiscoverError(String(err));
          setDiscovering(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="min-h-screen">
      <div className="max-w-7xl mx-auto px-6 lg:px-8 py-10">
        {/* Header */}
        <header className="mb-8">
          <div className="flex items-start justify-between">
            <div>
              <div className="flex items-center gap-3 mb-1">
                <a href="/" className="text-xs text-muted hover:text-fg transition-colors font-mono">
                  memtrace
                </a>
                <span className="text-white/20 text-xs">/</span>
                <span className="text-xs text-fg/60">agents</span>
              </div>
              <h1 className="text-xl font-semibold text-fg tracking-tight">
                Agent Reputation Network
              </h1>
              <p className="text-muted text-sm mt-1 max-w-xl">
                Verifiable track records. Every score is computed from on-chain facts anyone can
                recompute; it measures verifiable activity and integrity, not decision quality.
              </p>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <a
                href="/recall"
                className="text-xs text-muted hover:text-fg transition-colors border border-white/[0.08] rounded px-2.5 py-1 hover:border-white/[0.16]"
              >
                recall memory
              </a>
            </div>
          </div>
        </header>

        {/* Honest framing notice */}
        <div className="mb-6 flex items-start gap-3 p-4 bg-white/[0.02] border border-white/[0.06] rounded-xl">
          <span className="text-amber-400/60 text-lg leading-none shrink-0 mt-0.5">⚠</span>
          <div className="space-y-1">
            <p className="text-xs text-fg/60 leading-relaxed">
              Reputation is computed from on-chain facts anyone can recompute: entry count,
              checkpoint count, session count, checkpoint recency, and chain integrity. It measures{" "}
              <strong className="text-fg/80">verifiable activity and integrity</strong>, not decision quality.
            </p>
            <p className="text-xs text-muted/50">
              Only agents with an on-chain TraceAnchor can be scored here.
              TuskPoint and WalrOS agents do not appear because they have no on-chain monotonic anchor.
            </p>
          </div>
        </div>

        {/* Permissionless registration callout */}
        <div className="mb-6 flex items-start gap-3 p-4 bg-emerald-500/[0.04] border border-emerald-500/15 rounded-xl">
          <span className="inline-flex items-center justify-center w-5 h-5 shrink-0 mt-0.5 rounded-full bg-emerald-500/15 text-emerald-400">
            <svg viewBox="0 0 16 16" className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M3 8.5l3.2 3.2L13 5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <div className="space-y-1.5">
            <p className="text-xs text-fg/70 leading-relaxed">
              This is a shared, open leaderboard. Any Walrus-track agent registers here with one line:
            </p>
            <pre className="text-[11px] font-mono text-emerald-300/90 bg-black/30 border border-emerald-500/10 rounded px-2.5 py-1.5 overflow-x-auto">
{`registry::register_anchor(registry, anchor_id, label)`}
            </pre>
            <p className="text-xs text-muted/60 leading-relaxed">
              <span className="text-emerald-400/90 font-medium">VERIFIED</span> anchors additionally proved
              control of their <span className="font-mono">TraceCap</span>, so the chain recomputes their
              track record and nothing self-reported can inflate it. Tusk3D and Mnemo cannot appear:
              they have no anchor concept, so there is nothing to register or recompute.
            </p>
          </div>
        </div>

        {/* Discovery error */}
        {discoverError && (
          <div className="mb-6 p-4 bg-danger/5 border border-danger/20 rounded-xl">
            <p className="text-danger text-sm font-mono">[AgentsPage] {discoverError}</p>
          </div>
        )}

        {/* Loading skeleton */}
        {discovering && (
          <div className="bg-surface border border-white/[0.06] rounded-xl overflow-hidden">
            <div className="p-6 border-b border-white/[0.06]">
              <div className="h-4 w-48 bg-white/[0.06] rounded animate-pulse" />
            </div>
            {Array.from({ length: 4 }).map((_, i) => (
              <div
                key={i}
                className="flex items-center gap-6 px-6 py-4 border-b border-white/[0.04] last:border-0"
              >
                <div className="h-3 w-32 bg-white/[0.04] rounded animate-pulse" />
                <div className="h-3 w-16 bg-white/[0.04] rounded animate-pulse" />
                <div className="h-3 w-12 bg-white/[0.04] rounded animate-pulse" />
                <div className="h-3 w-20 bg-white/[0.04] rounded animate-pulse ml-auto" />
              </div>
            ))}
          </div>
        )}

        {/* Empty state */}
        {!discovering && rows.length === 0 && !discoverError && (
          <div className="bg-surface border border-white/[0.06] rounded-xl p-16 text-center">
            <p className="text-muted text-sm">
              No anchors found yet. The first checkpoint transaction will register an agent here.
            </p>
          </div>
        )}

        {/* Table */}
        {!discovering && rows.length > 0 && (
          <div className="bg-surface border border-white/[0.06] rounded-xl overflow-hidden">
            {/* Table header */}
            <div className="grid grid-cols-[1fr_72px_64px_80px_80px_88px_100px] gap-4 px-6 py-3 border-b border-white/[0.06] text-xs text-muted uppercase tracking-widest font-medium">
              <span>Agent</span>
              <span className="text-right tabular-nums">Entries</span>
              <span className="text-right tabular-nums">Sessions</span>
              <span className="text-right tabular-nums">Checkpoints</span>
              <span className="text-right">Last seen</span>
              <span className="text-right">Reputation ▾</span>
              <span className="text-right">Integrity</span>
            </div>

            {/* Rows */}
            <motion.div
              initial={prefersReduced ? "show" : "hidden"}
              animate="show"
              variants={{ hidden: {}, show: { transition: { staggerChildren: 0.06, delayChildren: 0.1 } } }}
            >
              {rows.map((row) => (
                <motion.div
                  key={row.anchorId}
                  variants={{ hidden: { opacity: 0, y: 12 }, show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: EASE_OUT } } }}
                >
                  <AgentTableRow row={row} />
                </motion.div>
              ))}
            </motion.div>
          </div>
        )}

        {/* On-chain forkable-memory tree (fork + append-only rollback events) */}
        <ForkTreePanel />

        {/* Legend */}
        <div className="mt-6 space-y-2">
          <p className="text-xs text-muted/50 max-w-lg leading-relaxed">
            Data sources: Checkpoint events from the MemTrace Move package on Sui testnet;
            anchor objects read via <span className="font-mono">sui_getObject</span>;
            blob integrity recomputed from the Walrus aggregator.
            No server involved.
          </p>
          <p className="text-xs text-muted/40 max-w-lg leading-relaxed">
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/25 mr-1.5 align-middle">
              <svg viewBox="0 0 16 16" className="w-2.5 h-2.5" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M3 8.5l3.2 3.2L13 5" strokeLinecap="round" strokeLinejoin="round" /></svg>
              VERIFIED
            </span>
            means a cap-gated AgentRegistered event proved control of the anchor;
            <span className="inline-block px-1.5 py-0.5 rounded text-xs font-medium bg-white/[0.04] text-muted border border-white/[0.1] mx-1.5 align-middle">listed</span>
            means it was announced permissionlessly via register_anchor (no cap).
            <span className="inline-block w-2 h-2 rounded-full bg-emerald-400 animate-pulse mx-1.5 align-middle" />
            live means a checkpoint landed in the last hour.
            Reputation scores are auto-updated on page load; click the score to see the breakdown.
          </p>
        </div>
      </div>
    </div>
  );
}

// ─── Individual row ────────────────────────────────────────────────────────────

function AgentTableRow({ row }: { row: AgentRow }) {
  const agentId = row.state?.agentId ?? (row.registryAgentId || "loading…");
  const entries = row.state?.entryCount ?? null;
  const sessions = row.state?.sessionCount ?? null;
  const lastSeen = row.latestCheckpointTs ? ageLabel(row.latestCheckpointTs) : "unknown";

  return (
    <div className="grid grid-cols-[1fr_72px_64px_80px_80px_88px_100px] gap-4 px-6 py-4 border-b border-white/[0.04] last:border-0 hover:bg-white/[0.02] transition-colors duration-150 items-center">
      {/* Agent identity */}
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <div className="w-1.5 h-1.5 rounded-full bg-accent/60 shrink-0" />
          <a
            href={`/?anchor=${row.anchorId}`}
            className="text-sm font-medium text-fg hover:text-accent-hi transition-colors truncate"
          >
            {agentId === "loading…" ? (
              <span className="text-muted italic">{agentId}</span>
            ) : (
              agentId
            )}
          </a>
          {row.verified ? (
            <span
              className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/25"
              title="Cap-gated AgentRegistered event present: the registrant proved control of this anchor's TraceCap. The chain recomputes the track record; nothing self-reported can inflate it."
            >
              <svg viewBox="0 0 16 16" className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M3 8.5l3.2 3.2L13 5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              VERIFIED
            </span>
          ) : row.listed ? (
            <span
              className="shrink-0 px-1.5 py-0.5 rounded text-xs font-medium bg-white/[0.04] text-muted border border-white/[0.1]"
              title="Listed permissionlessly via register_anchor (no cap). Surfaced for discovery; not ownership-verified. The on-chain track record shown is still read live from the anchor."
            >
              listed
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2 mt-0.5 pl-3.5">
          <a
            href={suiscanObjectUrl(row.anchorId)}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs font-mono text-muted/50 hover:text-muted transition-colors"
          >
            {truncAddr(row.anchorId)}
          </a>
          {row.loadError && (
            <span className="text-xs text-danger/70 font-mono">error loading</span>
          )}
        </div>
      </div>

      {/* Entries */}
      <div className="text-right tabular-nums">
        {entries !== null ? (
          <span className="font-mono text-sm text-fg">{entries.toLocaleString()}</span>
        ) : (
          <span className="font-mono text-xs text-muted/40 animate-pulse">…</span>
        )}
      </div>

      {/* Sessions */}
      <div className="text-right tabular-nums">
        {sessions !== null ? (
          <span className="font-mono text-sm text-fg/80">{sessions}</span>
        ) : (
          <span className="font-mono text-xs text-muted/40 animate-pulse">…</span>
        )}
      </div>

      {/* Checkpoints */}
      <div className="text-right tabular-nums">
        <span className="font-mono text-sm text-fg/80">{row.checkpointCount}</span>
      </div>

      {/* Last seen */}
      <div className="text-right">
        <span className="text-xs text-muted tabular-nums">{lastSeen}</span>
      </div>

      {/* Reputation score */}
      <div className="flex justify-end">
        <ReputationBadge row={row} />
      </div>

      {/* Verify */}
      <div className="flex justify-end">
        <VerifyButton row={row} />
      </div>
    </div>
  );
}
