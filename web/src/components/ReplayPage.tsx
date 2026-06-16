"use client";

import { useState, useEffect, useCallback, useRef } from "react";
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
    // Reset state when anchor changes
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
      <div className="max-w-7xl mx-auto px-6 lg:px-8 py-10">
        {/* Page header */}
        <header className="mb-8">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-6">
              <div>
                <h1 className="text-xl font-semibold text-fg tracking-tight">
                  MemTrace
                </h1>
                <p className="text-muted text-sm mt-1">
                  Verifiable agent memory timeline, powered by Walrus and Sui.
                </p>
              </div>
              <a
                href="/agents"
                className="text-xs text-muted hover:text-fg transition-colors border border-white/[0.08] rounded px-2.5 py-1 hover:border-white/[0.16]"
              >
                all agents
              </a>
            </div>
            <a
              href={suiscanObjectUrl(anchorId)}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-muted hover:text-fg transition-colors font-mono"
            >
              view anchor
            </a>
          </div>
        </header>

        {/* Anchor header */}
        <section className="mb-6">
          <AnchorHeader
            anchor={anchor}
            loading={anchorLoading}
            error={anchorError}
          />
        </section>

        {/* Entries error */}
        {entriesError && (
          <div className="mb-6 p-4 bg-danger/5 border border-danger/20 rounded-xl">
            <p className="text-danger text-sm font-mono">
              [entries] {entriesError}
            </p>
          </div>
        )}

        {/* Main content: timeline + verify */}
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_340px] gap-6 items-start">
          <Timeline
            entries={entries}
            checkpoints={checkpoints}
            loading={entriesLoading}
            liveTailEnabled={liveTailEnabled}
            onToggleLiveTail={toggleLiveTail}
            tamperedSeq={tamperedSeq}
          />
          <div className="flex flex-col gap-6">
            <VerifyPanel entries={entries} anchor={anchor} />
            <ConfidenceDriftPanel entries={entries} loading={entriesLoading} />
            <DualProofPanel anchor={anchor} anchorId={anchorId} />
            <TamperPanel entries={entries} onTamperedSeq={setTamperedSeq} />
            <InfoPanel anchor={anchor} checkpoints={checkpoints} />
          </div>
        </div>
      </div>
    </div>
  );
}

function InfoPanel({
  anchor,
  checkpoints,
}: {
  anchor: AnchorState | null;
  checkpoints: CheckpointEvent[];
}) {
  if (!anchor) return null;

  return (
    <div className="bg-surface border border-white/[0.06] rounded-xl p-6">
      <h3 className="text-fg font-semibold text-sm mb-4">Checkpoints</h3>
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
                  <span className="text-xs font-mono text-fg/70">
                    seq {cp.fromSeq} to {cp.toSeq}
                  </span>
                  <span className="text-xs text-muted">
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
