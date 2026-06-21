/**
 * constants.ts: Static config for the web replay page.
 * Read-only: no wallet, no signing. All data from public Sui RPC + Walrus aggregator.
 */

// Live showcase anchor (24/7 feeder), used for the read-only replay timeline.
export const ANCHOR_ID =
  "0x92ceabd4c0cdcaf00ab5da3357e79ef61cee2dd2880ea806be073c87f80afa19";

// Original package id. Sui upgrades preserve the original module address, so
// emitted events keep this type forever (`0xe5f1c042::trace::Checkpoint`).
// ALL event-type queries (Checkpoint, AgentRegistered) MUST use this id, even
// after upgrades, or they match zero events.
export const PACKAGE_ID =
  "0xe5f1c042ecadc81f26009a07c6cc7627a593eb2674dc77988aa2de16e8072647";

// Latest published package (v6, 2026-06-21): adds fork + rollback_checkpoint and
// the ForkCreated / Rollback events + the ForkedFromKey/RolledBackKey dynamic-field
// structs (on-chain forkable memory). New Move calls (trace::create / checkpoint /
// checkpoint_with_ttl / fork / rollback_checkpoint / registry::register) target this
// id to run the newest on-chain code.
// Upgrade lineage: original 0xe5f1c042 -> v2 0xb41d7db7 -> v3 0xf181d06a ->
// v4 0x81a74ec1 -> v5 0x26fb2c60 -> v6 (this).
export const LATEST_PACKAGE_ID =
  "0x80fc153b48e62655c2ca6d42b3c2ea86c5fdd14f00c674d4b776ea547fcfd7cf";

// AgentRegistry shared object (new package)
export const REGISTRY_ID =
  "0x187b493a0345e701356fe77eb00f2a752f505d96a6b3ab31a8e67874bb1b78ef";

// Package id that introduced register_anchor / AnchorListed (v4, 2026-06-20).
// Unlike Checkpoint and AgentRegistered (which existed at the original publish and
// therefore keep the original module address 0xe5f1c042 on every emitted event),
// AnchorListed is a NEW event type added in the v4 upgrade. Events for a type that
// did not exist at original publish are emitted under the upgraded package id, so
// AnchorListed must be queried by THIS id, not PACKAGE_ID. Querying it under the
// original id matches zero events (verified on testnet 2026-06-20).
export const LISTED_EVENT_PACKAGE_ID =
  "0x81a74ec1c7db86a3f7f204d1479a352d6a35b97a27b900ca0cd479cae91b01ba";

// Package id that introduced checkpoint_with_ttl + the TtlKey dynamic-field struct
// and the CheckpointTtl event (v5, 2026-06-21). The blob TTL (Walrus end_epoch) is
// stored in a dynamic field of type `<this>::trace::TtlKey` on each anchor, and the
// CheckpointTtl event is emitted under this id. Like AnchorListed, a struct/event
// added in an upgrade carries the upgraded package id, so the TtlKey type tag and
// CheckpointTtl event query MUST use THIS id (not the original 0xe5f1c042).
export const TTL_PACKAGE_ID =
  "0x26fb2c606cbcc105b0e9dc929ecf1e46c132fdb379f926c85ca453b93e5ac07a";

// Package id that introduced fork + rollback_checkpoint and the ForkCreated / Rollback
// events + the ForkedFromKey/RolledBackKey dynamic-field structs (v6, 2026-06-21). Like
// AnchorListed and CheckpointTtl, these are NEW event/struct types added in the upgrade,
// so they carry the upgraded (v6) package id, not the original 0xe5f1c042. The fork-tree
// view MUST query ForkCreated and Rollback under THIS id (querying the original matches
// zero events). The ForkedFromKey / RolledBackKey dynamic-field type tags also use this id.
export const FORK_PACKAGE_ID =
  "0x80fc153b48e62655c2ca6d42b3c2ea86c5fdd14f00c674d4b776ea547fcfd7cf";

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
