/**
 * constants.ts: Static config for the web replay page.
 * Read-only: no wallet, no signing. All data from public Sui RPC + Walrus aggregator.
 */

// New package (registry republish 2026-06-16)
export const ANCHOR_ID =
  "0x92ceabd4c0cdcaf00ab5da3357e79ef61cee2dd2880ea806be073c87f80afa19";

export const PACKAGE_ID =
  "0xe5f1c042ecadc81f26009a07c6cc7627a593eb2674dc77988aa2de16e8072647";

// AgentRegistry shared object (new package)
export const REGISTRY_ID =
  "0x187b493a0345e701356fe77eb00f2a752f505d96a6b3ab31a8e67874bb1b78ef";

export const SUI_NETWORK = "testnet";

export const SUI_RPC = "https://fullnode.testnet.sui.io:443";

export const WALRUS_AGGREGATOR = "https://aggregator.walrus-testnet.walrus.space";

/** Walrus publisher: where the connected wallet writes its trace segment blob. */
export const WALRUS_PUBLISHER = "https://publisher.walrus-testnet.walrus.space";

/** Number of epochs to store a judge-published blob (long enough for judging). */
export const WALRUS_EPOCHS = 15;

/** Sui Clock shared object (always 0x6). */
export const SUI_CLOCK = "0x6";

/** Suiscan object URL */
export function suiscanObjectUrl(id: string): string {
  return `https://suiscan.xyz/testnet/object/${id}`;
}

/** Suiscan tx URL */
export function suiscanTxUrl(digest: string): string {
  return `https://suiscan.xyz/testnet/tx/${digest}`;
}

/** Walrus aggregator blob URL */
export function walrusBlobUrl(blobId: string): string {
  return `${WALRUS_AGGREGATOR}/v1/blobs/${blobId}`;
}

/** Max entries to fetch per page to keep it bounded */
export const MAX_EVENTS_PAGE = 50;

/** Max entries to display in timeline before scrubber */
export const MAX_DISPLAY_ENTRIES = 200;

export const KIND_COLORS: Record<string, string> = {
  decision: "#3b82f6",
  observation: "#8b5cf6",
  action: "#10b981",
  error: "#ef4444",
  state: "#f59e0b",
  handoff: "#a855f7",
  artifact: "#06b6d4",
};

export const KIND_BG: Record<string, string> = {
  decision: "bg-blue-500/10 text-blue-400 border-blue-500/20",
  observation: "bg-violet-500/10 text-violet-400 border-violet-500/20",
  action: "bg-emerald-500/10 text-emerald-400 border-emerald-500/20",
  error: "bg-red-500/10 text-red-400 border-red-500/20",
  state: "bg-amber-500/10 text-amber-400 border-amber-500/20",
  handoff: "bg-purple-500/10 text-purple-400 border-purple-500/20",
  artifact: "bg-cyan-500/10 text-cyan-400 border-cyan-500/20",
};
