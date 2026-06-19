"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { motion, useReducedMotion, type Easing } from "framer-motion";
import type { TraceEntry } from "@memtrace/core";
import { readAnchorState, queryCheckpointEvents } from "../lib/sui";
import { fetchSegment } from "../lib/walrus";
import type { AnchorState, CheckpointEvent } from "../lib/sui";
import AnchorHeader from "./AnchorHeader";
import Timeline from "./Timeline";
import VerifyPanel from "./VerifyPanel";
import TamperPanel from "./TamperPanel";
import ConfidenceDriftPanel from "./ConfidenceDriftPanel";
import DualProofPanel from "./DualProofPanel";
import { ANCHOR_ID, suiscanObjectUrl } from "../lib/constants";

const EASE_OUT: Easing = "easeOut";

const fadeUp = {
  hidden: { opacity: 0, y: 20 },
  show: (i: number) => ({
    opacity: 1,
    y: 0,
    transition: { duration: 0.4, ease: EASE_OUT, delay: i * 0.08 },
  }),
};

/** How often to poll anchor for live tail updates (ms) */
const LIVE_POLL_MS = 15_000;

/** Read ?anchor= from the URL, falling back to the default ANCHOR_ID */
function getActiveAnchorId(): string {
  if (typeof window === "undefined") return ANCHOR_ID;
  const params = new URLSearchParams(window.location.search);
  const a = params.get("anchor");
  return a && a.startsWith("0x") ? a : ANCHOR_ID;
}

export default function ReplayPage() {
  const prefersReduced = useReducedMotion();
  const [anchorId, setAnchorId] = useState<string>(ANCHOR_ID);
  const [anchor, setAnchor] = useState<AnchorState | null>(null);
  const [checkpoints, setCheckpoints] = useState<CheckpointEvent[]>([]);
  const [entries, setEntries] = useState<TraceEntry[]>([]);
  const [anchorLoading, setAnchorLoading] = useState(true);
  const [entriesLoading, setEntriesLoading] = useState(true);
  const [anchorError, setAnchorError] = useState<string | null>(null);
  const [entriesError, setEntriesError] = useState<string | null>(null);
  const [liveTailEnabled, setLiveTailEnabled] = useState(true);
  const [tamperedSeq, setTamperedSeq] = useState<number | null>(null);
  const lastBlobIdRef = useRef<string>("");
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Read ?anchor= from URL on mount (client-only)
  useEffect(() => {
    const id = getActiveAnchorId();
    setAnchorId(id);
  }, []);

  /** Load the anchor state and checkpoint events */
  const loadAnchor = useCallback(async (id: string) => {
    try {
      const [anchorState, events] = await Promise.all([
        readAnchorState(id),
        queryCheckpointEvents(id),
      ]);
      setAnchor(anchorState);
      setCheckpoints(events);
      setAnchorError(null);
      return anchorState;
    } catch (err) {
      console.error("[ReplayPage] loadAnchor failed:", err);
      setAnchorError(String(err));
      return null;
    } finally {
      setAnchorLoading(false);
    }
  }, []);

  /** Load segment entries from the anchor's latest blob */
  const loadEntries = useCallback(async (anchorState: AnchorState) => {
    const blobId = anchorState.latestBlobId;
    if (!blobId || blobId === lastBlobIdRef.current) return;

    try {
      setEntriesLoading(true);
      const fetched = await fetchSegment(blobId);
      setEntries(fetched);
      lastBlobIdRef.current = blobId;
      setEntriesError(null);
    } catch (err) {
      console.error("[ReplayPage] loadEntries failed:", err);
      setEntriesError(String(err));
    } finally {
      setEntriesLoading(false);
    }
  }, []);

  /** Initial load — re-runs when anchorId changes */
  useEffect(() => {
    let cancelled = false;
    setAnchor(null);
    setCheckpoints([]);
    setEntries([]);
    lastBlobIdRef.current = "";
    setAnchorLoading(true);
    setEntriesLoading(true);
    setAnchorError(null);
    setEntriesError(null);

    (async () => {
      const anchorState = await loadAnchor(anchorId);
      if (!cancelled && anchorState) {
        await loadEntries(anchorState);
      }
    })();
    return () => { cancelled = true; };
  }, [anchorId, loadAnchor, loadEntries]);

  /** Live tail polling */
  useEffect(() => {
    if (!liveTailEnabled) {
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }

    const poll = async () => {
      const anchorState = await loadAnchor(anchorId);
      if (anchorState) {
        await loadEntries(anchorState);
      }
      if (liveTailEnabled) {
        pollTimerRef.current = setTimeout(poll, LIVE_POLL_MS);
      }
    };

    pollTimerRef.current = setTimeout(poll, LIVE_POLL_MS);
    return () => {
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [liveTailEnabled, loadAnchor, loadEntries, anchorId]);

  const toggleLiveTail = useCallback(() => {
    setLiveTailEnabled((v) => !v);
  }, []);

  return (
    <div className="min-h-screen bg-bg">
      {/* Nav */}
      <nav className="border-b border-white/[0.05] bg-bg/80 backdrop-blur-sm sticky top-0 z-10">
        <div className="max-w-7xl mx-auto px-6 lg:px-8 h-14 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <span className="text-fg font-semibold tracking-tight">MemTrace</span>
            <span className="text-muted text-xs font-mono hidden sm:block">forensic timeline</span>
          </div>
          <div className="flex items-center gap-4">
            <a
              href="/create"
              className="text-xs text-emerald-300 hover:text-emerald-200 transition-colors border border-emerald-500/30 rounded px-2.5 py-1 hover:border-emerald-400/50"
            >
              own a trace
            </a>
            <a
              href="/recall"
              className="text-xs text-muted hover:text-fg transition-colors border border-white/[0.08] rounded px-2.5 py-1 hover:border-white/[0.16]"
            >
              recall memory
            </a>
            <a
              href="/agents"
              className="text-xs text-muted hover:text-fg transition-colors border border-white/[0.08] rounded px-2.5 py-1 hover:border-white/[0.16]"
            >
              all agents
            </a>
            <a
              href={suiscanObjectUrl(anchorId)}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-muted hover:text-fg transition-colors font-mono"
            >
              {anchorId.slice(0, 8)}…{anchorId.slice(-6)}
            </a>
          </div>
        </div>
      </nav>

      {/* Hero */}
      <section className="max-w-7xl mx-auto px-6 lg:px-8 pt-16 pb-12">
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_auto] gap-12 items-center">
          <div>
            <motion.h1
              className="text-3xl lg:text-4xl font-semibold text-fg leading-snug tracking-tight mb-4"
              variants={fadeUp}
              initial={prefersReduced ? "show" : "hidden"}
              animate="show"
              custom={0}
            >
              Forensic memory for autonomous agents
            </motion.h1>
            <motion.p
              className="text-muted text-base leading-relaxed max-w-prose mb-6"
              variants={fadeUp}
              initial={prefersReduced ? "show" : "hidden"}
              animate="show"
              custom={1}
            >
              Hash-chained decision logs anchored on Sui. Every entry verified, nothing erased.
            </motion.p>
            <motion.div
              className="flex items-center gap-3 flex-wrap"
              variants={fadeUp}
              initial={prefersReduced ? "show" : "hidden"}
              animate="show"
              custom={2}
            >
              <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-medium bg-accent/10 text-accent-hi border border-accent/20">
                <span className="w-1.5 h-1.5 rounded-full bg-accent-hi animate-pulse shrink-0" />
                Live 24/7
              </span>
              <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-medium bg-white/[0.04] text-fg/70 border border-white/[0.08]">
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" className="shrink-0">
                  <path d="M6 1L7.5 4.5H11L8.25 6.75L9.25 10.5L6 8.5L2.75 10.5L3.75 6.75L1 4.5H4.5L6 1Z" fill="currentColor" opacity="0.8"/>
                </svg>
                On-chain anchored
              </span>
              <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-medium bg-white/[0.04] text-fg/70 border border-white/[0.08]">
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" className="shrink-0">
                  <rect x="1" y="3" width="10" height="7" rx="1.5" stroke="currentColor" strokeWidth="1.2" fill="none"/>
                  <path d="M4 3V2.5C4 1.67 4.67 1 5.5 1H6.5C7.33 1 8 1.67 8 2.5V3" stroke="currentColor" strokeWidth="1.2" fill="none"/>
                </svg>
                blake2b-256
              </span>
            </motion.div>
          </div>

          {/* Mini timeline preview */}
          <MiniTimelinePreview prefersReduced={!!prefersReduced} />
        </div>
      </section>

      <div className="max-w-7xl mx-auto px-6 lg:px-8 pb-16">
        {/* Trust Anchor */}
        <motion.div
          className="mb-6 mt-2"
          variants={fadeUp}
          initial={prefersReduced ? "show" : "hidden"}
          animate="show"
          custom={0}
        >
          <AnchorHeader
            anchor={anchor}
            loading={anchorLoading}
            error={anchorError}
          />
        </motion.div>

        {/* Entries error */}
        {entriesError && (
          <div className="my-6 p-4 bg-danger/5 border border-danger/20 rounded-xl">
            <p className="text-danger text-sm font-mono">
              [entries] {entriesError}
            </p>
          </div>
        )}

        {/* Main: timeline + sidebar */}
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_340px] gap-6 items-start mt-6">
          <motion.div
            variants={fadeUp}
            initial={prefersReduced ? "show" : "hidden"}
            animate="show"
            custom={1}
          >
            <Timeline
              entries={entries}
              checkpoints={checkpoints}
              loading={entriesLoading}
              liveTailEnabled={liveTailEnabled}
              onToggleLiveTail={toggleLiveTail}
              tamperedSeq={tamperedSeq}
            />
          </motion.div>
          <motion.div
            className="flex flex-col gap-6"
            initial={prefersReduced ? "show" : "hidden"}
            animate="show"
            variants={{ hidden: {}, show: { transition: { staggerChildren: 0.07, delayChildren: 0.25 } } }}
          >
            {[
              <VerifyPanel key="verify" entries={entries} anchor={anchor} />,
              <ConfidenceDriftPanel key="drift" entries={entries} loading={entriesLoading} />,
              <DualProofPanel key="dual" anchor={anchor} anchorId={anchorId} />,
              <TamperPanel key="tamper" entries={entries} onTamperedSeq={setTamperedSeq} />,
              <CheckpointHistoryPanel key="cp" anchor={anchor} checkpoints={checkpoints} />,
            ].map((panel, i) => (
              <motion.div
                key={i}
                variants={{ hidden: { opacity: 0, y: 14 }, show: { opacity: 1, y: 0, transition: { duration: 0.35, ease: EASE_OUT } } }}
              >
                {panel}
              </motion.div>
            ))}
          </motion.div>
        </div>
      </div>
    </div>
  );
}

function MiniTimelinePreview({ prefersReduced }: { prefersReduced: boolean }) {
  const items = [
    { seq: 5321, kind: "decision", color: "#3b82f6", text: "Route call to fallback model" },
    { seq: 5322, kind: "action", color: "#10b981", text: "Executed API request" },
    { seq: 5323, kind: "observation", color: "#8b5cf6", text: "Received 200 OK response" },
  ];

  return (
    <motion.div
      className="hidden lg:flex flex-col gap-1 w-72"
      initial={prefersReduced ? "show" : "hidden"}
      animate="show"
      variants={{ hidden: {}, show: { transition: { staggerChildren: 0.1, delayChildren: 0.3 } } }}
    >
      {items.map((item) => (
        <motion.div
          key={item.seq}
          className="bg-surface border border-white/[0.06] rounded-lg px-3 py-2.5 flex items-start gap-3"
          variants={{ hidden: { opacity: 0, x: 16 }, show: { opacity: 1, x: 0, transition: { duration: 0.35, ease: EASE_OUT } } }}
        >
          <div
            className="w-1 self-stretch rounded-full shrink-0 mt-0.5"
            style={{ backgroundColor: item.color + "88" }}
          />
          <div className="min-w-0">
            <div className="flex items-center gap-2 mb-0.5">
              <span
                className="text-[10px] font-mono font-medium px-1.5 py-px rounded"
                style={{ color: item.color, backgroundColor: item.color + "18" }}
              >
                {item.kind}
              </span>
              <span className="text-[10px] font-mono text-muted/50 tabular-nums">#{item.seq}</span>
            </div>
            <p className="text-xs text-fg/60 truncate">{item.text}</p>
          </div>
        </motion.div>
      ))}
    </motion.div>
  );
}

function CheckpointHistoryPanel({
  anchor,
  checkpoints,
}: {
  anchor: AnchorState | null;
  checkpoints: CheckpointEvent[];
}) {
  if (!anchor) return null;

  return (
    <div className="bg-surface border border-white/[0.06] rounded-xl p-6 hover:bg-white/[0.02] hover:border-white/[0.1] hover:-translate-y-[2px] transition-all duration-150">
      <h3 className="text-fg font-semibold text-sm mb-4">Checkpoint History</h3>
      {checkpoints.length === 0 ? (
        <p className="text-muted text-xs">No checkpoints anchored yet for this trace.</p>
      ) : (
        <div className="flex flex-col gap-2">
          {checkpoints
            .slice(-8)
            .reverse()
            .map((cp, i) => (
              <div
                key={i}
                className="flex items-center justify-between py-1.5 border-b border-white/[0.04] last:border-0"
              >
                <div className="flex flex-col gap-0.5">
                  <span className="text-xs font-mono text-fg/70 tabular-nums">
                    seq {cp.fromSeq} <span className="text-muted/40">&#8594;</span> {cp.toSeq}
                  </span>
                  <span className="text-xs text-muted font-mono">
                    session {cp.session}
                  </span>
                </div>
                <span className="text-xs font-mono text-muted tabular-nums">
                  {new Date(cp.ts).toLocaleTimeString()}
                </span>
              </div>
            ))}
          {checkpoints.length > 8 && (
            <p className="text-muted text-xs pt-1">
              +{checkpoints.length - 8} earlier checkpoints
            </p>
          )}
        </div>
      )}
    </div>
  );
}
