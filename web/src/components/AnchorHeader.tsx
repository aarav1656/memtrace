"use client";

import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "framer-motion";
import type { AnchorState } from "../lib/sui";
import { readWalrusEpoch } from "../lib/sui";
import { suiscanObjectUrl, walrusBlobUrl, ANCHOR_ID } from "../lib/constants";

function useCountUp(target: number, duration = 600): number {
  const prefersReduced = useReducedMotion();
  const [display, setDisplay] = useState(0);
  const rafRef = useRef<number>(0);
  const startRef = useRef<number>(0);
  const startValRef = useRef<number>(0);

  useEffect(() => {
    if (prefersReduced) { setDisplay(target); return; }
    startRef.current = performance.now();
    startValRef.current = display;

    const step = (now: number) => {
      const elapsed = now - startRef.current;
      const t = Math.min(elapsed / duration, 1);
      const ease = 1 - Math.pow(1 - t, 3);
      setDisplay(Math.round(startValRef.current + (target - startValRef.current) * ease));
      if (t < 1) rafRef.current = requestAnimationFrame(step);
    };

    rafRef.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  return display;
}

interface Props {
  anchor: AnchorState | null;
  loading: boolean;
  error: string | null;
}

function Stat({
  label,
  value,
}: {
  label: string;
  value: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs uppercase tracking-widest text-muted-hi font-medium">
        {label}
      </span>
      <div className="text-fg">{value}</div>
    </div>
  );
}

function ExternalLink({
  href,
  children,
}: {
  href: string;
  children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-accent-hi hover:text-fg underline underline-offset-2 transition-colors duration-150"
    >
      {children}
    </a>
  );
}

function truncate(s: string, n = 8): string {
  if (s.length <= n * 2 + 3) return s;
  return `${s.slice(0, n)}…${s.slice(-n)}`;
}

function ShieldIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" className="text-accent-hi shrink-0">
      <path
        d="M8 1.5L2 4v4c0 3.5 2.5 6 6 6.5C14 14 16 11.5 16 8V4L8 1.5z"
        stroke="currentColor"
        strokeWidth="1.2"
        fill="none"
        strokeLinejoin="round"
      />
      <path
        d="M5.5 8l2 2 3-3.5"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function AnimatedCount({ value }: { value: number }) {
  const display = useCountUp(value);
  return <>{display.toLocaleString()}</>;
}

/**
 * BLOB TTL tile: epochs remaining for the on-chain head blob, computed from the
 * anchor's on-chain `latest_end_epoch` minus the live Walrus epoch. This is the
 * "this blob is alive right now" proof that turns the field's #1 demo-day failure
 * (a dead testnet blob at judging) into a visible, self-healing property.
 *
 * green  : > 5 epochs of TTL remaining (healthy)
 * amber  : 1..5 epochs remaining (renewal due soon; the feeder republishes)
 * red    : <= 0 epochs (expired or expiring this epoch)
 * muted  : end_epoch not recorded (pre-TTL checkpoint) or epoch read failed
 */
function BlobTtl({ endEpoch }: { endEpoch: number }) {
  const [currentEpoch, setCurrentEpoch] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    readWalrusEpoch("testnet")
      .then((e) => {
        if (!alive) return;
        if (e > 0) setCurrentEpoch(e);
        else setFailed(true);
      })
      .catch((err) => {
        console.error("[AnchorHeader] readWalrusEpoch failed:", err);
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  if (!endEpoch) {
    return <span className="text-muted text-xs font-mono">not recorded</span>;
  }
  if (failed || currentEpoch === null) {
    return (
      <span className="text-muted text-xs font-mono">
        ends epoch {endEpoch.toLocaleString()}
      </span>
    );
  }

  const remaining = endEpoch - currentEpoch;
  const tone =
    remaining > 5
      ? { dot: "bg-accent-hi", text: "text-accent-hi" }
      : remaining >= 1
        ? { dot: "bg-amber-400", text: "text-amber-400" }
        : { dot: "bg-danger", text: "text-danger" };
  const label =
    remaining > 0
      ? `${remaining.toLocaleString()} epoch${remaining === 1 ? "" : "s"} left`
      : "expiring";

  return (
    <span
      className={`inline-flex items-center gap-1.5 font-mono text-sm font-semibold ${tone.text}`}
      title={`Walrus epoch ${currentEpoch.toLocaleString()} / blob ends at epoch ${endEpoch.toLocaleString()}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${tone.dot} shrink-0`} />
      {label}
    </span>
  );
}

export default function AnchorHeader({ anchor, loading, error }: Props) {
  if (error) {
    return (
      <div className="glass rounded-2xl p-6">
        <p className="text-danger text-sm font-mono">[AnchorHeader] {error}</p>
      </div>
    );
  }

  if (loading || !anchor) {
    return (
      <div className="glass rounded-2xl p-7 animate-pulse">
        <div className="h-5 w-48 bg-white/[0.07] rounded mb-6" />
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-6">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="flex flex-col gap-2">
              <div className="h-3 w-20 bg-white/[0.05] rounded" />
              <div className="h-6 w-24 bg-white/[0.07] rounded" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  const rootHashShort = anchor.rootHash
    ? `${anchor.rootHash.slice(0, 8)}…${anchor.rootHash.slice(-8)}`
    : "none";

  return (
    <div className="gradient-border glass rounded-2xl p-7">
      <div className="flex items-center justify-between mb-6 flex-wrap gap-3">
        <div className="flex items-center gap-3">
          <ShieldIcon />
          <h2 className="text-fg font-semibold text-base">
            {anchor.agentId}
          </h2>
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold bg-accent/15 text-accent-hi border border-teal/30 px-2.5 py-0.5 rounded-full">
            <span className="w-1.5 h-1.5 rounded-full bg-accent-hi animate-pulse shrink-0" />
            LIVE
          </span>
          <span className="text-xs text-muted-hi font-mono bg-white/[0.05] border border-white/[0.08] px-2 py-0.5 rounded">
            testnet
          </span>
        </div>
        <ExternalLink href={suiscanObjectUrl(anchor.anchorId)}>
          <span className="text-xs font-mono">{truncate(ANCHOR_ID, 8)}</span>
        </ExternalLink>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-x-6 gap-y-5">
        <Stat
          label="Entries"
          value={
            <span className="tabular-nums font-mono text-2xl font-bold text-fg">
              <AnimatedCount value={anchor.entryCount} />
            </span>
          }
        />
        <Stat
          label="Sessions"
          value={
            <span className="tabular-nums font-mono text-2xl font-bold text-fg">
              <AnimatedCount value={anchor.sessionCount} />
            </span>
          }
        />
        <Stat
          label="Latest Blob"
          value={
            anchor.latestBlobId ? (
              <ExternalLink href={walrusBlobUrl(anchor.latestBlobId)}>
                <span className="font-mono text-xs">
                  {truncate(anchor.latestBlobId, 8)}
                </span>
              </ExternalLink>
            ) : (
              <span className="text-muted text-xs font-mono">none</span>
            )
          }
        />
        <Stat
          label="Blob TTL"
          value={<BlobTtl endEpoch={anchor.latestEndEpoch} />}
        />
        <Stat
          label="Root Hash"
          value={
            <span className="font-mono text-xs text-muted" title={anchor.rootHash}>
              {rootHashShort}
            </span>
          }
        />
        <Stat
          label="Explorer"
          value={
            <ExternalLink href={suiscanObjectUrl(anchor.anchorId)}>
              <span className="font-mono text-xs">suiscan</span>
            </ExternalLink>
          }
        />
        <Stat
          label="Created"
          value={
            <span className="font-mono text-xs">
              {new Date(anchor.createdMs).toLocaleDateString()}
            </span>
          }
        />
      </div>
    </div>
  );
}
