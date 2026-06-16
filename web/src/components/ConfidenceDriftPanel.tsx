"use client";

/**
 * ConfidenceDriftPanel.tsx
 * F6: Confidence-drift watch for the replay page.
 *
 * Plots decision entry confidence over seq as a sparkline + heat strip.
 * Flags drift: sustained decline or volatility spikes.
 *
 * Integrity note: confidence values come from an anchored, hash-chained trace
 * the operator cannot retroactively mutate. This proves the *integrity* of the
 * recorded confidence, not whether the agent's decisions were correct.
 *
 * Degrades gracefully: hidden when the trace has no decision entries with confidence.
 */

import type { TraceEntry } from "@memtrace/core";

interface DecisionBodyWithConfidence {
  confidence: number;
}

interface ConfidencePoint {
  seq: number;
  ts: number;
  confidence: number;
}

function extractConfidencePoints(entries: TraceEntry[]): ConfidencePoint[] {
  const pts: ConfidencePoint[] = [];
  for (const e of entries) {
    if (e.kind !== "decision") continue;
    const b = e.body as Record<string, unknown> | null;
    if (!b) continue;
    if (typeof b["confidence"] !== "number") continue;
    const c = b["confidence"] as number;
    if (c < 0 || c > 1) continue;
    pts.push({ seq: e.seq, ts: e.ts, confidence: c });
  }
  return pts;
}

/**
 * Rolling average over a window of N points.
 */
function rollingAvg(pts: ConfidencePoint[], window = 5): number[] {
  return pts.map((_, i) => {
    const start = Math.max(0, i - window + 1);
    const slice = pts.slice(start, i + 1);
    return slice.reduce((acc, p) => acc + p.confidence, 0) / slice.length;
  });
}

/**
 * Detect drift:
 * - "decline": rolling avg drops by >= 0.15 over the last 10 points.
 * - "volatile": stddev of last 10 >= 0.20.
 * - "stable": otherwise.
 */
function detectDrift(pts: ConfidencePoint[]): "decline" | "volatile" | "stable" {
  if (pts.length < 5) return "stable";

  const last10 = pts.slice(-10);
  const vals = last10.map((p) => p.confidence);
  const mean = vals.reduce((a, v) => a + v, 0) / vals.length;
  const variance = vals.reduce((a, v) => a + Math.pow(v - mean, 2), 0) / vals.length;
  const stddev = Math.sqrt(variance);

  // Volatility check first
  if (stddev >= 0.20) return "volatile";

  // Decline: compare first half avg vs second half avg
  const avgs = rollingAvg(pts, 5);
  const midpoint = Math.floor(avgs.length / 2);
  const recentAvg = avgs.slice(-5).reduce((a, v) => a + v, 0) / 5;
  const earlierAvg = avgs.slice(Math.max(0, midpoint - 5), midpoint).reduce((a, v) => a + v, 0) / 5;
  if (pts.length >= 10 && earlierAvg - recentAvg >= 0.15) return "decline";

  return "stable";
}

/**
 * Confidence color band:
 * >= 0.7: blue (high)
 * 0.4-0.7: amber (medium)
 * < 0.4: red (low)
 */
function confidenceColor(c: number): string {
  if (c >= 0.7) return "#3b82f6"; // blue
  if (c >= 0.4) return "#f59e0b"; // amber
  return "#ef4444"; // red
}

function confidenceBgClass(c: number): string {
  if (c >= 0.7) return "bg-blue-500/20";
  if (c >= 0.4) return "bg-amber-500/20";
  return "bg-red-500/20";
}

// ─── Sparkline ────────────────────────────────────────────────────────────────

function Sparkline({ pts }: { pts: ConfidencePoint[] }) {
  const W = 280;
  const H = 48;
  const PAD = 4;

  if (pts.length < 2) return null;

  const minC = 0;
  const maxC = 1;

  const xScale = (i: number) => PAD + (i / (pts.length - 1)) * (W - PAD * 2);
  const yScale = (c: number) =>
    H - PAD - ((c - minC) / (maxC - minC)) * (H - PAD * 2);

  // Build polyline path
  const polyPoints = pts
    .map((p, i) => `${xScale(i).toFixed(1)},${yScale(p.confidence).toFixed(1)}`)
    .join(" ");

  // Area fill path
  const areaPath = [
    `M ${xScale(0).toFixed(1)},${H - PAD}`,
    ...pts.map((p, i) => `L ${xScale(i).toFixed(1)},${yScale(p.confidence).toFixed(1)}`),
    `L ${xScale(pts.length - 1).toFixed(1)},${H - PAD}`,
    "Z",
  ].join(" ");

  // Rolling avg line
  const avgVals = rollingAvg(pts, 5);
  const avgPoints = avgVals
    .map((a, i) => `${xScale(i).toFixed(1)},${yScale(a).toFixed(1)}`)
    .join(" ");

  return (
    <svg
      width={W}
      height={H}
      viewBox={`0 0 ${W} ${H}`}
      className="overflow-visible"
      aria-label="Confidence sparkline"
    >
      {/* Threshold lines */}
      <line
        x1={PAD}
        y1={yScale(0.7).toFixed(1)}
        x2={W - PAD}
        y2={yScale(0.7).toFixed(1)}
        stroke="#3b82f620"
        strokeWidth="1"
        strokeDasharray="3 3"
      />
      <line
        x1={PAD}
        y1={yScale(0.4).toFixed(1)}
        x2={W - PAD}
        y2={yScale(0.4).toFixed(1)}
        stroke="#f59e0b20"
        strokeWidth="1"
        strokeDasharray="3 3"
      />

      {/* Area fill */}
      <path d={areaPath} fill="url(#confGrad)" opacity="0.25" />

      {/* Main confidence line */}
      <polyline
        points={polyPoints}
        fill="none"
        stroke="#6366f1"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
      />

      {/* Rolling avg overlay */}
      <polyline
        points={avgPoints}
        fill="none"
        stroke="#818cf8"
        strokeWidth="1"
        strokeDasharray="4 2"
        strokeLinejoin="round"
        opacity="0.6"
      />

      {/* Latest point dot */}
      {pts.length > 0 && (
        <circle
          cx={xScale(pts.length - 1).toFixed(1)}
          cy={yScale(pts[pts.length - 1].confidence).toFixed(1)}
          r="3"
          fill={confidenceColor(pts[pts.length - 1].confidence)}
        />
      )}

      <defs>
        <linearGradient id="confGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#6366f1" stopOpacity="0.5" />
          <stop offset="100%" stopColor="#6366f1" stopOpacity="0.0" />
        </linearGradient>
      </defs>
    </svg>
  );
}

// ─── Heat strip ───────────────────────────────────────────────────────────────

function HeatStrip({ pts }: { pts: ConfidencePoint[] }) {
  if (pts.length === 0) return null;

  return (
    <div
      className="flex h-4 rounded overflow-hidden gap-px"
      title="Confidence heat strip: blue=high, amber=medium, red=low"
      aria-label="Confidence heat strip"
    >
      {pts.map((p, i) => (
        <div
          key={i}
          className="flex-1 min-w-px"
          style={{ backgroundColor: confidenceColor(p.confidence) + "cc" }}
          title={`seq ${p.seq}: ${Math.round(p.confidence * 100)}%`}
        />
      ))}
    </div>
  );
}

// ─── Stats row ────────────────────────────────────────────────────────────────

function StatItem({ label, value, highlight }: { label: string; value: string; highlight?: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-xs text-muted/70 uppercase tracking-wider font-medium">{label}</span>
      <span className={`text-sm font-mono font-semibold tabular-nums ${highlight ?? "text-fg"}`}>
        {value}
      </span>
    </div>
  );
}

// ─── Drift badge ──────────────────────────────────────────────────────────────

function DriftBadge({ drift }: { drift: "decline" | "volatile" | "stable" }) {
  if (drift === "stable") {
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-medium bg-success/10 text-success border border-success/20">
        <span className="w-1.5 h-1.5 rounded-full bg-success shrink-0" />
        stable
      </span>
    );
  }
  if (drift === "decline") {
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-medium bg-amber-500/10 text-amber-400 border border-amber-500/20">
        <span className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0 animate-pulse" />
        declining
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-medium bg-red-500/10 text-red-400 border border-red-500/20">
      <span className="w-1.5 h-1.5 rounded-full bg-red-400 shrink-0 animate-pulse" />
      volatile
    </span>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

interface Props {
  entries: TraceEntry[];
  loading: boolean;
}

export default function ConfidenceDriftPanel({ entries, loading }: Props) {
  const pts = extractConfidencePoints(entries);

  // Degrade gracefully: hide if no confidence data
  if (!loading && pts.length === 0) return null;

  if (loading && pts.length === 0) {
    return (
      <div className="bg-surface border border-white/[0.06] rounded-xl p-6 animate-pulse">
        <div className="h-4 w-40 bg-white/[0.06] rounded mb-3" />
        <div className="h-12 w-full bg-white/[0.04] rounded mb-2" />
        <div className="h-4 w-full bg-white/[0.03] rounded" />
      </div>
    );
  }

  const drift = detectDrift(pts);
  const latestConf = pts.length > 0 ? pts[pts.length - 1].confidence : null;
  const avgConf = pts.length > 0
    ? pts.reduce((a, p) => a + p.confidence, 0) / pts.length
    : null;
  const minConf = pts.length > 0 ? Math.min(...pts.map((p) => p.confidence)) : null;

  // Band counts for summary
  const high = pts.filter((p) => p.confidence >= 0.7).length;
  const mid = pts.filter((p) => p.confidence >= 0.4 && p.confidence < 0.7).length;
  const low = pts.filter((p) => p.confidence < 0.4).length;

  return (
    <div className="bg-surface border border-white/[0.06] rounded-xl p-6">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div>
          <h3 className="text-fg font-semibold text-sm">Confidence Drift</h3>
          <p className="text-muted text-xs mt-0.5">
            Chain-verified confidence recorded by the agent
          </p>
        </div>
        <DriftBadge drift={drift} />
      </div>

      {/* Sparkline */}
      <div className="mb-3 -mx-1">
        <Sparkline pts={pts} />
      </div>

      {/* Heat strip */}
      <div className="mb-4">
        <HeatStrip pts={pts} />
        <div className="flex items-center justify-between mt-1">
          <span className="text-xs text-muted/50">seq {pts[0]?.seq ?? 0}</span>
          <span className="text-xs text-muted/50">seq {pts[pts.length - 1]?.seq ?? 0}</span>
        </div>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-3 gap-4 pt-4 border-t border-white/[0.04] mb-4">
        <StatItem
          label="Latest"
          value={latestConf !== null ? `${Math.round(latestConf * 100)}%` : "—"}
          highlight={
            latestConf !== null
              ? latestConf >= 0.7
                ? "text-blue-400"
                : latestConf >= 0.4
                ? "text-amber-400"
                : "text-red-400"
              : undefined
          }
        />
        <StatItem
          label="Average"
          value={avgConf !== null ? `${Math.round(avgConf * 100)}%` : "—"}
        />
        <StatItem
          label="Min"
          value={minConf !== null ? `${Math.round(minConf * 100)}%` : "—"}
          highlight={minConf !== null && minConf < 0.4 ? "text-red-400" : undefined}
        />
      </div>

      {/* Band distribution */}
      <div className="flex items-center gap-3 text-xs">
        <div className="flex items-center gap-1.5">
          <span className="w-2 h-2 rounded-sm bg-blue-500/70 shrink-0" />
          <span className="text-muted tabular-nums font-mono">{high} high</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-2 h-2 rounded-sm bg-amber-500/70 shrink-0" />
          <span className="text-muted tabular-nums font-mono">{mid} mid</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-2 h-2 rounded-sm bg-red-500/70 shrink-0" />
          <span className="text-muted tabular-nums font-mono">{low} low</span>
        </div>
        <span className="text-muted/40 ml-auto tabular-nums font-mono">
          {pts.length} decisions
        </span>
      </div>

      {/* Drift explanation */}
      {drift !== "stable" && (
        <div className="mt-4 p-3 rounded-lg bg-white/[0.02] border border-white/[0.04]">
          {drift === "decline" && (
            <p className="text-xs text-amber-400/80 leading-relaxed">
              Rolling confidence has declined by 15+ percentage points over recent decisions.
              This is the confidence the agent recorded; integrity is chain-proven,
              not decision quality.
            </p>
          )}
          {drift === "volatile" && (
            <p className="text-xs text-red-400/80 leading-relaxed">
              Confidence is swinging sharply between decisions (stddev over 20%).
              The agent appears uncertain. These values are tamper-evident
              from the on-chain hash chain.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
