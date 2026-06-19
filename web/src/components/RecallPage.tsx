"use client";

/**
 * RecallPage.tsx
 * Semantic memory recall over live, verified MemTrace data. Runs entirely in the
 * browser against public Sui RPC + the Walrus aggregator (see lib/recall.ts).
 * Recalls the most relevant PAST agent memories by meaning, reputation-weighted,
 * with each source anchor verified before it is trusted.
 */

import { useCallback, useState } from "react";
import { motion, useReducedMotion, type Easing } from "framer-motion";
import { recall, type RecallHit, type RecallResponse } from "../lib/recall";
import { KIND_BG, KIND_COLORS, suiscanObjectUrl, walrusBlobUrl } from "../lib/constants";

const EASE_OUT: Easing = "easeOut";

const fadeUp = {
  hidden: { opacity: 0, y: 16 },
  show: (i: number) => ({
    opacity: 1,
    y: 0,
    transition: { duration: 0.35, ease: EASE_OUT, delay: i * 0.04 },
  }),
};

function truncId(id: string, n = 6): string {
  if (!id) return "";
  const clean = id.startsWith("0x") ? id : `0x${id}`;
  if (clean.length <= n * 2 + 3) return clean;
  return `${clean.slice(0, n + 2)}…${clean.slice(-n)}`;
}

function tsLabel(ms: number): string {
  if (!ms) return "";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

function KindBadge({ kind }: { kind: string }) {
  const cls = KIND_BG[kind] ?? "bg-white/[0.06] text-muted border-white/[0.06]";
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium border ${cls}`}>
      {kind}
    </span>
  );
}

function HitCard({ hit, index }: { hit: RecallHit; index: number }) {
  const prefersReduced = useReducedMotion();
  const kindColor = KIND_COLORS[hit.entry.kind] ?? "#6b7280";

  return (
    <motion.div
      variants={fadeUp}
      custom={index}
      initial={prefersReduced ? "show" : "hidden"}
      animate="show"
      className="border border-white/[0.06] rounded-xl bg-white/[0.02] hover:bg-white/[0.03] transition-colors overflow-hidden"
    >
      <div className="flex">
        <div
          className="w-0.5 shrink-0 self-stretch rounded-r-full"
          style={{ backgroundColor: kindColor + "88" }}
        />
        <div className="flex-1 min-w-0 px-5 py-4">
          {/* Header: kind + identity + verification */}
          <div className="flex items-start justify-between gap-3 mb-2">
            <div className="flex items-center gap-2 flex-wrap min-w-0">
              <span className="text-muted/60 font-mono text-xs tabular-nums">{index + 1}.</span>
              <KindBadge kind={hit.entry.kind} />
              <span className="font-mono text-xs text-muted tabular-nums">#{hit.entry.seq}</span>
              <span className="font-mono text-xs text-muted">{hit.entry.session}</span>
              {hit.entry.ts ? (
                <span className="font-mono text-xs text-muted/50">{tsLabel(hit.entry.ts)}</span>
              ) : null}
            </div>
            {hit.verified ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium bg-success/10 text-success border border-success/20 shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-success" />
                verified
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium bg-danger/10 text-danger border border-danger/20 shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-danger" />
                UNVERIFIED
              </span>
            )}
          </div>

          {/* The memory text */}
          <p className="text-fg/85 text-sm leading-relaxed mb-3 break-words">{hit.text}</p>

          {/* Score row */}
          <div className="flex items-center gap-4 flex-wrap mb-3">
            <div className="flex items-baseline gap-1.5">
              <span className="text-2xl font-semibold text-fg tabular-nums leading-none">
                {hit.score.toFixed(3)}
              </span>
              <span className="text-xs text-muted">score</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-sm font-mono text-accent-hi tabular-nums">
                {hit.similarity.toFixed(3)}
              </span>
              <span className="text-xs text-muted/70">similarity</span>
            </div>
            <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-white/[0.06] text-fg/70 border border-white/[0.08] font-mono">
              trust {hit.trustScore}/100
            </span>
          </div>

          {/* Verify reason when unverified */}
          {!hit.verified && hit.verifyReason ? (
            <p className="text-danger/80 text-xs font-mono leading-relaxed mb-3 break-all">
              {hit.verifyReason}
            </p>
          ) : null}

          {/* Source row */}
          <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs font-mono pt-3 border-t border-white/[0.04]">
            <span className="text-muted/60">agent</span>
            <span className="text-fg/70 break-all">{hit.sourceAgentId || "(unknown)"}</span>
            <span className="text-muted/60">anchor</span>
            <a
              href={suiscanObjectUrl(hit.sourceAnchorId)}
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent-hi hover:text-fg underline underline-offset-2 transition-colors break-all"
            >
              {truncId(hit.sourceAnchorId, 8)}
            </a>
            <span className="text-muted/60">blob</span>
            <a
              href={walrusBlobUrl(hit.blobId)}
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent-hi hover:text-fg underline underline-offset-2 transition-colors break-all"
            >
              {hit.blobId.slice(0, 14)}…{hit.blobId.slice(-8)}
            </a>
          </div>
        </div>
      </div>
    </motion.div>
  );
}

export default function RecallPage() {
  const prefersReduced = useReducedMotion();
  const [query, setQuery] = useState("");
  const [topK, setTopK] = useState(6);
  const [trustWeight, setTrustWeight] = useState(0.35);
  const [requireVerified, setRequireVerified] = useState(true);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [response, setResponse] = useState<RecallResponse | null>(null);
  const [searched, setSearched] = useState(false);

  const onSearch = useCallback(
    async (e?: React.FormEvent) => {
      if (e) e.preventDefault();
      const q = query.trim();
      if (!q || loading) return;
      setLoading(true);
      setError(null);
      setSearched(true);
      try {
        const res = await recall(q, {
          topK,
          trustWeight,
          requireVerified,
          maxAnchors: 8,
        });
        setResponse(res);
      } catch (err) {
        console.error("[RecallPage] recall failed:", err);
        setError(err instanceof Error ? err.message : String(err));
        setResponse(null);
      } finally {
        setLoading(false);
      }
    },
    [query, topK, trustWeight, requireVerified, loading]
  );

  return (
    <div className="min-h-screen bg-bg">
      {/* Nav */}
      <nav className="border-b border-white/[0.05] bg-bg/80 backdrop-blur-sm sticky top-0 z-10">
        <div className="max-w-7xl mx-auto px-6 lg:px-8 h-14 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <span className="text-fg font-semibold tracking-tight">MemTrace</span>
            <span className="text-muted text-xs font-mono hidden sm:block">semantic recall</span>
          </div>
          <div className="flex items-center gap-4">
            <a
              href="/"
              className="text-xs text-muted hover:text-fg transition-colors border border-white/[0.08] rounded px-2.5 py-1 hover:border-white/[0.16]"
            >
              timeline
            </a>
            <a
              href="/create"
              className="text-xs text-emerald-300 hover:text-emerald-200 transition-colors border border-emerald-500/30 rounded px-2.5 py-1 hover:border-emerald-400/50"
            >
              own a trace
            </a>
            <a
              href="/agents"
              className="text-xs text-muted hover:text-fg transition-colors border border-white/[0.08] rounded px-2.5 py-1 hover:border-white/[0.16]"
            >
              all agents
            </a>
          </div>
        </div>
      </nav>

      <div className="max-w-4xl mx-auto px-6 lg:px-8 py-12">
        {/* Heading */}
        <motion.div
          variants={fadeUp}
          custom={0}
          initial={prefersReduced ? "show" : "hidden"}
          animate="show"
          className="mb-8"
        >
          <h1 className="text-2xl lg:text-3xl font-semibold text-fg tracking-tight mb-2">
            Semantic memory recall
          </h1>
          <p className="text-muted text-sm leading-relaxed max-w-2xl">
            Recall the most relevant past agent memories by meaning, across sessions and across
            agents. Results are weighted by each producing agent&apos;s on-chain reputation, and every
            source anchor is chain-verified before its memory is trusted.
          </p>
        </motion.div>

        {/* Search form */}
        <motion.form
          onSubmit={onSearch}
          variants={fadeUp}
          custom={1}
          initial={prefersReduced ? "show" : "hidden"}
          animate="show"
          className="mb-8"
        >
          <div className="flex gap-2 mb-4">
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="why did the agent widen the alert band?"
              className="flex-1 bg-white/[0.03] border border-white/[0.08] rounded-lg px-4 py-2.5 text-sm text-fg placeholder:text-muted/50 focus:outline-none focus:border-accent/50 transition-colors"
            />
            <button
              type="submit"
              disabled={loading || !query.trim()}
              className="px-5 py-2.5 rounded-lg text-sm font-medium bg-accent/15 text-accent-hi border border-accent/30 hover:bg-accent/25 hover:border-accent/50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
            >
              {loading ? "Searching…" : "Search"}
            </button>
          </div>

          {/* Controls */}
          <div className="flex items-center gap-6 flex-wrap text-xs">
            <label className="flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={requireVerified}
                onChange={(e) => setRequireVerified(e.target.checked)}
                className="accent-emerald-500 w-3.5 h-3.5"
              />
              <span className="text-fg/70">verified only</span>
            </label>

            <div className="flex items-center gap-2">
              <span className="text-muted">trust weight</span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={trustWeight}
                onChange={(e) => setTrustWeight(parseFloat(e.target.value))}
                className="accent-teal-500 w-32"
              />
              <span className="font-mono text-fg/70 tabular-nums w-8">{trustWeight.toFixed(2)}</span>
            </div>

            <label className="flex items-center gap-2">
              <span className="text-muted">top</span>
              <input
                type="number"
                min={1}
                max={20}
                value={topK}
                onChange={(e) => setTopK(Math.max(1, Math.min(20, parseInt(e.target.value) || 6)))}
                className="w-14 bg-white/[0.03] border border-white/[0.08] rounded px-2 py-1 text-fg font-mono text-xs focus:outline-none focus:border-accent/50"
              />
            </label>
          </div>
        </motion.form>

        {/* Error */}
        {error ? (
          <div className="mb-6 p-4 bg-danger/[0.06] border border-danger/30 rounded-xl">
            <p className="text-danger text-sm font-mono break-words">{error}</p>
          </div>
        ) : null}

        {/* Loading */}
        {loading ? (
          <div className="flex items-center gap-3 text-muted text-sm py-12 justify-center">
            <span className="w-4 h-4 border-2 border-white/20 border-t-accent rounded-full animate-spin" />
            <span>Fetching Walrus segments and verifying anchors…</span>
          </div>
        ) : null}

        {/* Results summary */}
        {!loading && response ? (
          <div className="mb-4 flex items-center gap-3 flex-wrap text-xs text-muted font-mono">
            <span className="inline-flex items-center px-2 py-0.5 rounded bg-white/[0.04] border border-white/[0.06]">
              embeddings: {response.backend}
            </span>
            <span>{response.candidateCount} verified candidates</span>
            <span className="text-muted/40">·</span>
            <span>{response.anchorsScanned} anchors scanned</span>
          </div>
        ) : null}

        {/* Results */}
        {!loading && response && response.hits.length > 0 ? (
          <div className="space-y-3">
            {response.hits.map((hit, i) => (
              <HitCard key={`${hit.blobId}-${hit.entry.seq}-${i}`} hit={hit} index={i} />
            ))}
          </div>
        ) : null}

        {/* Empty state */}
        {!loading && searched && response && response.hits.length === 0 && !error ? (
          <div className="py-12 text-center">
            <p className="text-muted text-sm">No relevant verified memories found.</p>
            <p className="text-muted/50 text-xs mt-1">
              Try a different query, or turn off &quot;verified only&quot; to widen the search.
            </p>
          </div>
        ) : null}

        {/* Pre-search hint */}
        {!loading && !searched ? (
          <p className="text-muted/40 text-xs text-center py-12">
            Enter a query to recall verified agent memories from live Sui + Walrus data.
          </p>
        ) : null}
      </div>
    </div>
  );
}
