"use client";

/**
 * AgentsPage.tsx
 * /agents route: discovers all TraceAnchors via Checkpoint events,
 * reads each anchor's live state, shows a sortable table with inline Verify.
 *
 * Data: 100% client-fetched, zero server state, static export compatible.
 * Bounded paging: max 10 pages of Checkpoint events (CLAUDE.md getLogs convention).
 */

import { useState, useEffect, useCallback } from "react";
import { discoverAnchors, readAnchorState } from "../lib/sui";
import { fetchSegment } from "../lib/walrus";
import type { AnchorSummary, AnchorState } from "../lib/sui";
import { verifyChain, verifyChainWithRoot } from "@memtrace/core";
import type { TraceEntry } from "@memtrace/core";
import { suiscanObjectUrl } from "../lib/constants";

// ─── types ────────────────────────────────────────────────────────────────────

interface AgentRow extends AnchorSummary {
  state: AnchorState | null;
  loadError: string | null;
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

// ─── VerifyButton ─────────────────────────────────────────────────────────────

function VerifyButton({
  row,
}: {
  row: AgentRow;
}) {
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

// ─── Main page ────────────────────────────────────────────────────────────────

export default function AgentsPage() {
  const [rows, setRows] = useState<AgentRow[]>([]);
  const [discovering, setDiscovering] = useState(true);
  const [discoverError, setDiscoverError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        setDiscovering(true);
        setDiscoverError(null);

        // 1. Discover all anchors via Checkpoint events (max 10 pages)
        const summaries = await discoverAnchors(10);

        if (cancelled) return;

        // 2. Sort by entry count desc (we'll get real entry counts below)
        const initialRows: AgentRow[] = summaries.map((s) => ({
          ...s,
          state: null,
          loadError: null,
        }));

        setRows(initialRows);
        setDiscovering(false);

        // 3. Load each anchor's live state in parallel (fire and update individually)
        await Promise.all(
          summaries.map(async (summary, idx) => {
            try {
              const state = await readAnchorState(summary.anchorId);
              if (cancelled) return;
              setRows((prev) => {
                const next = [...prev];
                next[idx] = { ...next[idx], state, loadError: null };
                // Sort by entryCount desc after each update
                next.sort((a, b) => (b.state?.entryCount ?? 0) - (a.state?.entryCount ?? 0));
                return next;
              });
            } catch (err) {
              console.error(`[AgentsPage] readAnchorState failed for ${summary.anchorId}:`, err);
              if (cancelled) return;
              setRows((prev) => {
                const next = [...prev];
                next[idx] = { ...next[idx], state: null, loadError: String(err) };
                return next;
              });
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

    return () => { cancelled = true; };
  }, []);

  return (
    <div className="min-h-screen bg-bg">
      <div className="max-w-7xl mx-auto px-6 lg:px-8 py-10">
        {/* Header */}
        <header className="mb-10">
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
                Agent Leaderboard
              </h1>
              <p className="text-muted text-sm mt-1 max-w-xl">
                Verifiable track records. Every number on this page is recomputable from public data; click Verify to do it yourself.
              </p>
            </div>
          </div>
        </header>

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
            <div className="grid grid-cols-[1fr_80px_72px_96px_96px_100px] gap-4 px-6 py-3 border-b border-white/[0.06] text-xs text-muted uppercase tracking-widest font-medium">
              <span>Agent</span>
              <span className="text-right tabular-nums">Entries</span>
              <span className="text-right tabular-nums">Sessions</span>
              <span className="text-right tabular-nums">Checkpoints</span>
              <span className="text-right">Last seen</span>
              <span className="text-right">Integrity</span>
            </div>

            {/* Rows */}
            {rows.map((row) => (
              <AgentTableRow key={row.anchorId} row={row} />
            ))}
          </div>
        )}

        {/* Legend */}
        <div className="mt-6 space-y-2">
          <p className="text-xs text-muted/50 max-w-lg leading-relaxed">
            Data sources: Checkpoint events from the MemTrace Move package on Sui testnet;
            anchor objects read via <span className="font-mono">sui_getObject</span>;
            blob integrity recomputed from the Walrus aggregator.
            No server involved.
          </p>
          <p className="text-xs text-muted/40 max-w-lg leading-relaxed">
            <span className="inline-block px-1.5 py-0.5 rounded text-xs font-medium bg-accent/10 text-accent border border-accent/20 mr-1.5">reg</span>
            means the agent opted in to the on-chain AgentRegistry. Track-record numbers
            are always recomputed from chain, never self-reported.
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
  const lastSeen = row.latestCheckpointTs
    ? ageLabel(row.latestCheckpointTs)
    : "unknown";

  return (
    <div className="grid grid-cols-[1fr_80px_72px_96px_96px_100px] gap-4 px-6 py-4 border-b border-white/[0.04] last:border-0 hover:bg-white/[0.02] transition-colors duration-150 items-center">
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
          {row.registered && (
            <span
              className="shrink-0 px-1.5 py-0.5 rounded text-xs font-medium bg-accent/10 text-accent border border-accent/20"
              title="Agent opted in to the on-chain AgentRegistry"
            >
              reg
            </span>
          )}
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

      {/* Verify */}
      <div className="flex justify-end">
        <VerifyButton row={row} />
      </div>
    </div>
  );
}
