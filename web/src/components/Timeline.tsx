"use client";

import { useState, useRef, useCallback, useEffect } from "react";
import { motion, AnimatePresence, useReducedMotion, type Easing } from "framer-motion";
import type { TraceEntry } from "@memtrace/core";
import type { CheckpointEvent } from "../lib/sui";
import { KIND_COLORS, KIND_BG } from "../lib/constants";
import EntryCard from "./EntryCard";

const EASE_OUT: Easing = "easeOut";

const entryVariants = {
  hidden: { opacity: 0, y: 10 },
  show: (i: number) => ({
    opacity: 1,
    y: 0,
    transition: { duration: 0.25, ease: EASE_OUT, delay: Math.min(i * 0.03, 0.45) },
  }),
  exit: { opacity: 0, transition: { duration: 0.15 } },
};

interface Props {
  entries: TraceEntry[];
  checkpoints: CheckpointEvent[];
  loading: boolean;
  liveTailEnabled: boolean;
  onToggleLiveTail: () => void;
  /** seq of the entry that broke the chain during tamper test */
  tamperedSeq?: number | null;
}

const ALL_KINDS = ["decision", "observation", "action", "error", "state", "artifact", "handoff"] as const;
type Kind = typeof ALL_KINDS[number];

/** Story mode: only these kinds visible */
const STORY_KINDS: Set<string> = new Set(["decision", "action"]);

export default function Timeline({
  entries,
  checkpoints,
  loading,
  liveTailEnabled,
  onToggleLiveTail,
  tamperedSeq,
}: Props) {
  const prefersReduced = useReducedMotion();
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);
  const [storyMode, setStoryMode] = useState(false);
  const [kindFilter, setKindFilter] = useState<Set<Kind>>(new Set());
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

  const toggleKindFilter = useCallback((kind: Kind) => {
    setKindFilter((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) {
        next.delete(kind);
      } else {
        next.add(kind);
      }
      return next;
    });
  }, []);

  const clearFilters = useCallback(() => {
    setKindFilter(new Set());
    setStoryMode(false);
  }, []);

  // Apply filters: story mode takes precedence
  const filteredEntries = storyMode
    ? entries.filter((e) => STORY_KINDS.has(e.kind))
    : kindFilter.size > 0
    ? entries.filter((e) => kindFilter.has(e.kind as Kind))
    : entries;

  // Determine visible range based on scrubber position
  const visibleEntries = (() => {
    if (scrubIndex === null || filteredEntries.length === 0) {
      return filteredEntries.slice(-100);
    }
    const idx = Math.round((scrubIndex / 100) * (filteredEntries.length - 1));
    const half = 50;
    const start = Math.max(0, idx - half);
    const end = Math.min(filteredEntries.length, idx + half);
    return filteredEntries.slice(start, end);
  })();

  const highlightSeq = (() => {
    if (scrubIndex === null || filteredEntries.length === 0) return null;
    const idx = Math.round((scrubIndex / 100) * (filteredEntries.length - 1));
    return filteredEntries[idx]?.seq ?? null;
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

  // Count per kind for filter badges
  const kindCounts = countByKind(entries);

  return (
    <div className="glass rounded-2xl overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-6 py-4 border-b border-white/[0.07]">
        <div className="flex items-center gap-4">
          <h3 className="text-fg font-semibold text-sm flex items-center gap-2.5">
            <span className="w-1 h-4 rounded-full bg-gradient-to-b from-accent-hi to-teal" />
            Memory Timeline
          </h3>
          {loading && (
            <span className="text-xs text-muted-hi animate-pulse">loading…</span>
          )}
          {!loading && entries.length > 0 && (
            <span className="text-xs text-muted-hi tabular-nums font-mono">
              {entries.length.toLocaleString()} entries
              {filteredEntries.length !== entries.length && (
                <span className="text-accent-hi"> ({filteredEntries.length.toLocaleString()} shown)</span>
              )}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {/* Story mode toggle */}
          <button
            onClick={() => { setStoryMode((v) => !v); setKindFilter(new Set()); }}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium border transition-colors duration-150 ${
              storyMode
                ? "bg-blue-500/10 text-blue-400 border-blue-500/20 hover:bg-blue-500/20"
                : "bg-white/[0.02] text-muted border-white/[0.06] hover:bg-white/[0.06]"
            }`}
            title="Show only decisions and actions (the agent's narrative)"
          >
            story
          </button>

          {/* Live tail toggle */}
          <button
            onClick={onToggleLiveTail}
            className={`flex items-center gap-2 px-3 py-1.5 rounded text-xs font-medium border transition-colors duration-150 ${
              liveTailEnabled
                ? "bg-accent/10 text-accent-hi border-accent/20 hover:bg-accent/20"
                : "bg-white/[0.02] text-muted border-white/[0.06] hover:bg-white/[0.06]"
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${liveTailEnabled ? "bg-accent-hi animate-pulse" : "bg-muted"}`}
            />
            {liveTailEnabled ? "live" : "paused"}
          </button>
        </div>
      </div>

      {/* Kind filter bar */}
      <div className="px-6 py-3 border-b border-white/[0.04] flex items-center gap-2 flex-wrap">
        {ALL_KINDS.map((kind) => {
          const count = kindCounts[kind] ?? 0;
          if (count === 0) return null;
          const active = kindFilter.has(kind);
          const bg = KIND_BG[kind] ?? "bg-white/[0.06] text-muted border-white/[0.06]";
          return (
            <button
              key={kind}
              onClick={() => { toggleKindFilter(kind); setStoryMode(false); }}
              className={`inline-flex items-center gap-1.5 px-2 py-1 rounded text-xs font-medium border transition-all duration-150 ${
                active
                  ? bg
                  : "bg-transparent text-muted/60 border-white/[0.04] hover:border-white/[0.12] hover:text-muted"
              }`}
            >
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{ backgroundColor: KIND_COLORS[kind] ?? "#6b7280" }}
              />
              {kind}
              <span className="font-mono tabular-nums text-[10px] opacity-70">{count}</span>
            </button>
          );
        })}
        {(kindFilter.size > 0 || storyMode) && (
          <button
            onClick={clearFilters}
            className="text-xs text-muted/50 hover:text-muted transition-colors ml-1"
          >
            clear
          </button>
        )}
      </div>

      {/* Session track + scrubber */}
      <div className="px-6 py-4 border-b border-white/[0.06]">
        {/* Session color track */}
        <div className="relative h-3 flex rounded-full overflow-hidden mb-3">
          {sessionSegments.length > 0 ? (
            sessionSegments.map((seg, i) => (
              <div
                key={i}
                className="transition-all"
                style={{
                  flex: seg.count,
                  backgroundColor: sessionColor(seg.session),
                  borderRight: i < sessionSegments.length - 1 ? "1px solid rgba(0,0,0,0.3)" : "none",
                }}
                title={`Session ${seg.session}: ${seg.count} entries (seq ${seg.fromSeq}–${seg.toSeq})`}
              />
            ))
          ) : (
            <div className="flex-1 bg-white/[0.04] rounded-full" />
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

        <div className="flex justify-between mt-1.5">
          <span className="text-xs font-mono text-muted tabular-nums">seq 0</span>
          {highlightSeq !== null && (
            <span className="text-xs font-mono text-accent-hi tabular-nums">seq {highlightSeq}</span>
          )}
          <span className="text-xs font-mono text-muted tabular-nums">
            seq {entries.length > 0 ? entries[entries.length - 1].seq : 0}
          </span>
        </div>
      </div>

      {/* Entry list with flowing timeline spine */}
      <div
        ref={listRef}
        className="overflow-y-auto relative"
        style={{ maxHeight: "520px" }}
      >
        {visibleEntries.length > 0 && (
          <div
            className="pointer-events-none absolute left-[10px] top-0 bottom-0 w-px timeline-spine z-0"
            aria-hidden
          />
        )}
        {loading && visibleEntries.length === 0 && (
          <div className="flex flex-col gap-2 p-6">
            {Array.from({ length: 8 }).map((_, i) => (
              <div
                key={i}
                className="h-16 rounded bg-white/[0.03] animate-pulse"
              />
            ))}
          </div>
        )}

        {!loading && visibleEntries.length === 0 && filteredEntries.length === 0 && entries.length > 0 && (
          <div className="p-12 text-center">
            <p className="text-fg-soft text-sm">
              No {kindFilter.size > 0 ? Array.from(kindFilter).join(", ") : ""} entries in this view.
            </p>
            <button onClick={clearFilters} className="text-xs text-accent-hi mt-2 hover:text-fg transition-colors">
              Clear filter
            </button>
          </div>
        )}

        {!loading && visibleEntries.length === 0 && entries.length === 0 && (
          <div className="p-16 text-center">
            <div className="inline-flex flex-col items-center gap-3">
              <div className="relative flex h-10 w-10 items-center justify-center rounded-full glass">
                <span className="w-2 h-2 rounded-full bg-accent-hi animate-pulse" />
              </div>
              <p className="text-fg-soft text-sm max-w-xs">
                The trace is quiet. Waiting for the agent to speak its next decision.
              </p>
            </div>
          </div>
        )}

        <AnimatePresence initial={false}>
          {visibleEntries.map((entry, i) =>
            prefersReduced ? (
              <EntryCard
                key={entry.seq}
                entry={entry}
                highlighted={entry.seq === highlightSeq}
                tampered={tamperedSeq != null && entry.seq === tamperedSeq}
              />
            ) : (
              <motion.div
                key={entry.seq}
                custom={i}
                variants={entryVariants}
                initial="hidden"
                animate="show"
                exit="exit"
                layout={false}
              >
                <EntryCard
                  entry={entry}
                  highlighted={entry.seq === highlightSeq}
                  tampered={tamperedSeq != null && entry.seq === tamperedSeq}
                />
              </motion.div>
            )
          )}
        </AnimatePresence>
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

function countByKind(entries: TraceEntry[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const e of entries) {
    counts[e.kind] = (counts[e.kind] ?? 0) + 1;
  }
  return counts;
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
    return SESSION_PALETTE[num % SESSION_PALETTE.length] + "55";
  }
  let h = 0;
  for (let i = 0; i < sessionLabel.length; i++) h = (h * 31 + sessionLabel.charCodeAt(i)) | 0;
  return SESSION_PALETTE[Math.abs(h) % SESSION_PALETTE.length] + "55";
}
