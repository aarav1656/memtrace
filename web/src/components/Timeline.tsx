"use client";

import { useState, useRef, useCallback, useEffect } from "react";
import type { TraceEntry } from "@memtrace/core";
import type { CheckpointEvent } from "../lib/sui";
import { KIND_COLORS, KIND_BG } from "../lib/constants";

interface Props {
  entries: TraceEntry[];
  checkpoints: CheckpointEvent[];
  loading: boolean;
  liveTailEnabled: boolean;
  onToggleLiveTail: () => void;
  /** seq of the entry that broke the chain during tamper test */
  tamperedSeq?: number | null;
}

function KindBadge({ kind }: { kind: string }) {
  const cls = KIND_BG[kind] ?? "bg-white/[0.06] text-muted border-white/[0.06]";
  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium border ${cls}`}
    >
      {kind}
    </span>
  );
}

function EntryRow({
  entry,
  highlighted,
  tampered,
}: {
  entry: TraceEntry;
  highlighted: boolean;
  tampered?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const ts = new Date(entry.ts).toISOString().replace("T", " ").slice(0, 23);

  return (
    <div
      className={`border-b border-white/[0.04] transition-colors duration-150 ${
        tampered
          ? "bg-danger/[0.06] border-l-2 border-l-danger/60"
          : highlighted
          ? "bg-white/[0.04]"
          : "hover:bg-white/[0.02]"
      }`}
    >
      <button
        onClick={() => setExpanded((v) => !v)}
        className="w-full text-left flex items-center gap-3 px-4 py-2.5"
      >
        {/* seq */}
        <span className="font-mono text-xs text-muted tabular-nums w-12 shrink-0 text-right">
          {entry.seq}
        </span>

        {/* kind color bar */}
        <span
          className="w-1 h-4 rounded-full shrink-0"
          style={{ backgroundColor: KIND_COLORS[entry.kind] ?? "#6b7280" }}
        />

        {/* kind badge */}
        <KindBadge kind={entry.kind} />

        {/* session */}
        <span className="text-xs text-muted shrink-0 font-mono">
          {entry.session}
        </span>

        {/* body summary */}
        <span className="text-sm text-fg/70 truncate flex-1 text-left">
          {summarizeBody(entry.body)}
        </span>

        {/* timestamp */}
        <span className="font-mono text-xs text-muted shrink-0">{ts}</span>

        {/* tamper marker */}
        {tampered && (
          <span
            className="shrink-0 text-danger text-xs font-mono font-bold"
            title="Chain broken here during tamper test"
          >
            ✕ broken
          </span>
        )}

        {/* expand toggle */}
        <span className="text-muted text-xs shrink-0 font-mono">
          {expanded ? "▲" : "▼"}
        </span>
      </button>

      {expanded && (
        <div className="px-4 pb-3 pt-1">
          <div className="bg-bg/50 border border-white/[0.06] rounded-lg p-4 overflow-x-auto">
            <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs font-mono mb-3">
              <span className="text-muted">hash</span>
              <span className="text-fg/60 break-all">{entry.hash}</span>
              <span className="text-muted">prev</span>
              <span className="text-fg/60 break-all">{entry.prev}</span>
            </div>
            <pre className="text-xs text-fg/80 whitespace-pre-wrap break-all leading-relaxed">
              {JSON.stringify(entry.body, null, 2)}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}

function summarizeBody(body: Record<string, unknown>): string {
  if (!body || typeof body !== "object") return "";
  const keys = Object.keys(body);
  if (keys.length === 0) return "{}";
  // Show first meaningful field
  for (const key of ["message", "text", "action", "reason", "summary", "note"]) {
    if (body[key] && typeof body[key] === "string") {
      const v = body[key] as string;
      return v.length > 80 ? v.slice(0, 80) + "…" : v;
    }
  }
  // Fall back to first string value
  for (const key of keys) {
    if (typeof body[key] === "string") {
      const v = body[key] as string;
      return `${key}: ${v.length > 70 ? v.slice(0, 70) + "…" : v}`;
    }
  }
  return JSON.stringify(body).slice(0, 80);
}

export default function Timeline({
  entries,
  checkpoints,
  loading,
  liveTailEnabled,
  onToggleLiveTail,
  tamperedSeq,
}: Props) {
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const isDragging = useRef(false);

  const totalEntries = entries.length;

  // When new entries arrive in live mode, auto-scroll to bottom
  useEffect(() => {
    if (liveTailEnabled && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [entries, liveTailEnabled]);

  // When tamperSeq is set, move scrubber so the entry is visible
  useEffect(() => {
    if (tamperedSeq == null || entries.length === 0) return;
    const idx = entries.findIndex((e) => e.seq === tamperedSeq);
    if (idx === -1) return;
    const pct = Math.round((idx / (entries.length - 1)) * 100);
    setScrubIndex(pct === 100 ? 99 : pct);
  }, [tamperedSeq, entries]);

  // Determine visible range based on scrubber position
  const visibleEntries = (() => {
    if (scrubIndex === null || entries.length === 0) {
      // Show last 100 by default (live tail)
      return entries.slice(-100);
    }
    // Show up to 100 entries centered around scrub point
    const idx = Math.round((scrubIndex / 100) * (totalEntries - 1));
    const half = 50;
    const start = Math.max(0, idx - half);
    const end = Math.min(totalEntries, idx + half);
    return entries.slice(start, end);
  })();

  const highlightSeq = (() => {
    if (scrubIndex === null || entries.length === 0) return null;
    const idx = Math.round((scrubIndex / 100) * (totalEntries - 1));
    return entries[idx]?.seq ?? null;
  })();

  const handleScrubberInput = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const val = Number(e.target.value);
      setScrubIndex(val === 100 ? null : val);
    },
    []
  );

  // Build session segments for the visual track
  const sessionSegments = buildSessionSegments(entries);

  return (
    <div className="bg-surface border border-white/[0.06] rounded-xl overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-6 py-4 border-b border-white/[0.06]">
        <div className="flex items-center gap-4">
          <h3 className="text-fg font-semibold text-sm">Timeline</h3>
          {loading && (
            <span className="text-xs text-muted animate-pulse">loading…</span>
          )}
          {!loading && entries.length > 0 && (
            <span className="text-xs text-muted tabular-nums font-mono">
              {entries.length.toLocaleString()} entries
            </span>
          )}
        </div>
        <button
          onClick={onToggleLiveTail}
          className={`flex items-center gap-2 px-3 py-1.5 rounded text-xs font-medium border transition-colors duration-150 ${
            liveTailEnabled
              ? "bg-success/10 text-success border-success/20 hover:bg-success/20"
              : "bg-white/[0.02] text-muted border-white/[0.06] hover:bg-white/[0.06]"
          }`}
        >
          <span
            className={`w-1.5 h-1.5 rounded-full ${liveTailEnabled ? "bg-success animate-pulse" : "bg-muted"}`}
          />
          {liveTailEnabled ? "live" : "paused"}
        </button>
      </div>

      {/* Session track + scrubber */}
      <div className="px-6 py-4 border-b border-white/[0.06]">
        {/* Session color track */}
        <div className="relative h-6 flex rounded overflow-hidden mb-2">
          {sessionSegments.length > 0 ? (
            sessionSegments.map((seg, i) => (
              <div
                key={i}
                className="flex items-center justify-center text-xs font-mono text-white/60 overflow-hidden transition-all"
                style={{
                  flex: seg.count,
                  backgroundColor: sessionColor(seg.session),
                  borderRight: i < sessionSegments.length - 1 ? "1px solid rgba(0,0,0,0.3)" : "none",
                }}
                title={`Session ${seg.session}: ${seg.count} entries (seq ${seg.fromSeq}–${seg.toSeq})`}
              >
                {seg.count > (totalEntries / 20) ? seg.session : ""}
              </div>
            ))
          ) : (
            <div className="flex-1 bg-white/[0.04] rounded" />
          )}

          {/* Checkpoint markers */}
          {checkpoints.map((cp, i) => {
            if (totalEntries === 0) return null;
            const pct = (cp.toSeq / totalEntries) * 100;
            return (
              <div
                key={i}
                className="absolute top-0 bottom-0 w-0.5 bg-accent/60"
                style={{ left: `${pct}%` }}
                title={`Checkpoint at seq ${cp.toSeq}`}
              />
            );
          })}
        </div>

        {/* Scrubber */}
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={scrubIndex ?? 100}
          onChange={handleScrubberInput}
          onMouseDown={() => { isDragging.current = true; }}
          onMouseUp={() => { isDragging.current = false; }}
          className="w-full h-1.5 accent-accent cursor-pointer"
          aria-label="Timeline scrubber"
        />

        <div className="flex justify-between mt-1">
          <span className="text-xs font-mono text-muted">
            seq 0
          </span>
          {highlightSeq !== null && (
            <span className="text-xs font-mono text-accent-hi">
              seq {highlightSeq}
            </span>
          )}
          <span className="text-xs font-mono text-muted">
            seq {entries.length > 0 ? entries[entries.length - 1].seq : 0}
          </span>
        </div>
      </div>

      {/* Entry list */}
      <div
        ref={listRef}
        className="overflow-y-auto"
        style={{ maxHeight: "480px" }}
      >
        {loading && visibleEntries.length === 0 && (
          <div className="flex flex-col gap-2 p-6">
            {Array.from({ length: 8 }).map((_, i) => (
              <div
                key={i}
                className="h-9 rounded bg-white/[0.03] animate-pulse"
              />
            ))}
          </div>
        )}

        {!loading && visibleEntries.length === 0 && (
          <div className="p-12 text-center">
            <p className="text-muted text-sm">
              No entries found. Check anchor status above.
            </p>
          </div>
        )}

        {visibleEntries.map((entry) => (
          <EntryRow
            key={entry.seq}
            entry={entry}
            highlighted={entry.seq === highlightSeq}
            tampered={tamperedSeq != null && entry.seq === tamperedSeq}
          />
        ))}
      </div>
    </div>
  );
}

interface SessionSegment {
  session: string;
  count: number;
  fromSeq: number;
  toSeq: number;
}

function buildSessionSegments(entries: TraceEntry[]): SessionSegment[] {
  if (entries.length === 0) return [];
  const segments: SessionSegment[] = [];
  let current: SessionSegment | null = null;

  for (const entry of entries) {
    if (!current || current.session !== entry.session) {
      if (current) segments.push(current);
      current = {
        session: entry.session,
        count: 1,
        fromSeq: entry.seq,
        toSeq: entry.seq,
      };
    } else {
      current.count++;
      current.toSeq = entry.seq;
    }
  }
  if (current) segments.push(current);
  return segments;
}

const SESSION_PALETTE = [
  "#3b82f6",
  "#6366f1",
  "#8b5cf6",
  "#a855f7",
  "#ec4899",
  "#06b6d4",
  "#0ea5e9",
  "#14b8a6",
];

function sessionColor(sessionLabel: string): string {
  const num = parseInt(sessionLabel.replace(/^s-/, ""), 10);
  if (!isNaN(num)) {
    return SESSION_PALETTE[num % SESSION_PALETTE.length] + "55"; // semi-transparent
  }
  // Hash the session string for consistent color
  let h = 0;
  for (let i = 0; i < sessionLabel.length; i++) h = (h * 31 + sessionLabel.charCodeAt(i)) | 0;
  return SESSION_PALETTE[Math.abs(h) % SESSION_PALETTE.length] + "55";
}
