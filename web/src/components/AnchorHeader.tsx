"use client";

import type { AnchorState } from "../lib/sui";
import { suiscanObjectUrl, walrusBlobUrl, ANCHOR_ID } from "../lib/constants";

interface Props {
  anchor: AnchorState | null;
  loading: boolean;
  error: string | null;
}

function Stat({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs uppercase tracking-widest text-muted font-medium">
        {label}
      </span>
      <span
        className={`text-fg text-sm font-semibold ${mono ? "font-mono" : ""}`}
      >
        {value}
      </span>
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

function truncate(s: string, n = 12): string {
  if (s.length <= n * 2 + 4) return s;
  return `${s.slice(0, n)}…${s.slice(-n)}`;
}

export default function AnchorHeader({ anchor, loading, error }: Props) {
  if (error) {
    return (
      <div className="bg-surface border border-white/[0.06] rounded-xl p-6">
        <p className="text-danger text-sm font-mono">[AnchorHeader] {error}</p>
      </div>
    );
  }

  if (loading || !anchor) {
    return (
      <div className="bg-surface border border-white/[0.06] rounded-xl p-6 animate-pulse">
        <div className="h-5 w-48 bg-white/[0.06] rounded mb-4" />
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-6">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="flex flex-col gap-2">
              <div className="h-3 w-20 bg-white/[0.04] rounded" />
              <div className="h-4 w-28 bg-white/[0.06] rounded" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  const rootHashShort = anchor.rootHash
    ? anchor.rootHash.slice(0, 16) + "…"
    : "none";

  return (
    <div className="bg-surface border border-white/[0.06] rounded-xl p-6">
      <div className="flex items-center justify-between mb-5">
        <div className="flex items-center gap-3">
          <div className="w-2 h-2 rounded-full bg-success animate-pulse" />
          <h2 className="text-fg font-semibold text-base">
            {anchor.agentId}
          </h2>
          <span className="text-xs text-muted font-mono bg-white/[0.04] border border-white/[0.06] px-2 py-0.5 rounded">
            testnet
          </span>
        </div>
        <ExternalLink href={suiscanObjectUrl(anchor.anchorId)}>
          <span className="text-xs font-mono">{truncate(ANCHOR_ID, 10)}</span>
        </ExternalLink>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-x-6 gap-y-4">
        <Stat
          label="Entries"
          value={
            <span className="tabular-nums font-mono text-lg text-fg">
              {anchor.entryCount.toLocaleString()}
            </span>
          }
        />
        <Stat
          label="Sessions"
          value={
            <span className="tabular-nums font-mono text-lg text-fg">
              {anchor.sessionCount}
            </span>
          }
        />
        <Stat
          label="Latest Blob"
          value={
            anchor.latestBlobId ? (
              <ExternalLink href={walrusBlobUrl(anchor.latestBlobId)}>
                <span className="font-mono text-xs">
                  {truncate(anchor.latestBlobId, 10)}
                </span>
              </ExternalLink>
            ) : (
              <span className="text-muted text-xs">none</span>
            )
          }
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
          label="Package"
          value={
            <ExternalLink href={suiscanObjectUrl(anchor.anchorId)}>
              <span className="font-mono text-xs">view on explorer</span>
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
