/// MemTrace on-chain anchor. A TraceAnchor is the ground-truth commitment for a
/// hash-chained agent decision log whose bytes live on Walrus. The anchor records
/// the entry count covered by the latest checkpoint, the blake2b-256 root hash of
/// that checkpoint, and the Walrus blob id where the log segment can be fetched.
///
/// Design invariants (no admin override anywhere):
///   - Only the holder of the matching TraceCap may mutate the anchor.
///   - checkpoint() enforces a monotonic to_seq (no rewinding).
///   - Hash-length validation: root_hash must be exactly 32 bytes.
#[allow(deprecated_usage)]
module memtrace::trace;

use std::string::String;
use sui::clock::Clock;
use sui::event;
use sui::dynamic_field as df;

// ---- named error codes ----

/// The cap presented does not match this anchor.
const ECapMismatch: u64 = 0;
/// to_seq is less than the current entry_count (rewind attempt).
const ERewind: u64 = 1;
/// root_hash is not exactly 32 bytes.
const EBadHashLength: u64 = 2;
/// At equal seq (to_seq == entry_count) the presented blob_id/root_hash differ
/// from what is already committed. An equal-seq call may only be an idempotent
/// retry of the exact same checkpoint; it may not substitute a different blob or
/// root without advancing the counter. Advancing the counter (to_seq > entry_count)
/// is the only way to point the anchor at new data.
const EEqualSeqSubstitution: u64 = 3;

// ---- objects ----

/// Shared anchor object. One per agent. Only the TraceCap owner may mutate it.
public struct TraceAnchor has key {
    id: UID,
    /// Address that created the anchor (informational; cap is the real authority).
    owner: address,
    /// Human-readable agent identifier, e.g. "leash-relay-mainnet".
    agent_id: String,
    /// Number of entries covered by the latest checkpoint. New checkpoints must
    /// present to_seq >= entry_count (monotonic, no rewinding history).
    entry_count: u64,
    /// blake2b-256 hash of the last entry covered by the latest checkpoint (32 bytes).
    root_hash: vector<u8>,
    /// Walrus blob id (base64url string) for the latest checkpoint segment.
    latest_blob_id: String,
    /// Number of sessions (incremented by start_session).
    session_count: u64,
    /// Unix milliseconds at creation.
    created_ms: u64,
}

/// Capability token. Holder may call checkpoint() and start_session() on the
/// anchor whose ID is stored here. Transferable (has store) so the owner can
/// delegate to an agent key in their key store.
public struct TraceCap has key, store {
    id: UID,
    anchor_id: ID,
}

// ---- events ----

/// Emitted by checkpoint(). Off-chain components (SDK, CLI, web replay) subscribe
/// to this event type to tail the anchor's history.
public struct Checkpoint has copy, drop {
    anchor_id: ID,
    blob_id: String,
    from_seq: u64,
    to_seq: u64,
    root_hash: vector<u8>,
    session: u64,
    ts: u64,
}

/// Emitted by start_session(). The SDK increments its local session counter to
/// match and marks the first new entry with the new session label.
public struct SessionStart has copy, drop {
    anchor_id: ID,
    session: u64,
    ts: u64,
}

// ---- entry functions ----

/// Create a new TraceAnchor shared object and transfer the matching TraceCap to
/// the transaction sender. Zero-entry initial state.
#[allow(lint(self_transfer))]
public fun create(
    agent_id: String,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    let anchor_id = object::new(ctx);
    let cap_anchor_id = object::uid_to_inner(&anchor_id);

    let anchor = TraceAnchor {
        id: anchor_id,
        owner: ctx.sender(),
        agent_id,
        entry_count: 0,
        root_hash: vector[],
        latest_blob_id: std::string::utf8(b""),
        session_count: 0,
        created_ms: clock.timestamp_ms(),
    };
    transfer::share_object(anchor);

    let cap = TraceCap {
        id: object::new(ctx),
        anchor_id: cap_anchor_id,
    };
    transfer::transfer(cap, ctx.sender());
}

/// Commit a checkpoint. Asserts:
///   1. cap.anchor_id == anchor object id (ECapMismatch).
///   2. to_seq >= anchor.entry_count (ERewind - monotonic invariant).
///   3. root_hash length == 32 (EBadHashLength).
///   4. At equal seq (to_seq == entry_count, and the counter is already past
///      genesis), the presented blob_id and root_hash must equal what is already
///      committed (EEqualSeqSubstitution). This allows an idempotent retry of the
///      exact same checkpoint (e.g. after a tx-submission timeout) while forbidding
///      a TraceCap holder from re-pointing the anchor at an arbitrary blob/root
///      without advancing the counter. New data must advance to_seq.
/// Updates the anchor fields (only when advancing) and emits a Checkpoint event.
public fun checkpoint(
    anchor: &mut TraceAnchor,
    cap: &TraceCap,
    blob_id: String,
    from_seq: u64,
    to_seq: u64,
    root_hash: vector<u8>,
    clock: &Clock,
) {
    assert!(cap.anchor_id == object::uid_to_inner(&anchor.id), ECapMismatch);
    assert!(to_seq >= anchor.entry_count, ERewind);
    assert!(root_hash.length() == 32, EBadHashLength);

    if (to_seq == anchor.entry_count && anchor.entry_count > 0) {
        // Idempotent-retry path: no advance. The supplied values must match the
        // committed ones exactly, otherwise this is a blob/root substitution.
        assert!(blob_id == anchor.latest_blob_id, EEqualSeqSubstitution);
        assert!(root_hash == anchor.root_hash, EEqualSeqSubstitution);
        // Do not mutate; re-emit the stored values so a retried tx still produces
        // an event tail entry without changing what the anchor commits to.
    } else {
        anchor.entry_count = to_seq;
        anchor.root_hash = root_hash;
        anchor.latest_blob_id = blob_id;
    };

    event::emit(Checkpoint {
        anchor_id: cap.anchor_id,
        blob_id: anchor.latest_blob_id,
        from_seq,
        to_seq,
        root_hash: anchor.root_hash,
        session: anchor.session_count,
        ts: clock.timestamp_ms(),
    });
}

// ---- Walrus TTL (end_epoch) extension, added in v5 ----
//
// Sui's `compatible` upgrade policy forbids changing existing struct fields or
// public function signatures, so the blob TTL (Walrus storage end_epoch) is added
// without touching `TraceAnchor`, `Checkpoint`, or `checkpoint()`:
//   - `checkpoint_with_ttl` does everything `checkpoint` does, then records the
//     end_epoch in a dynamic field on the anchor (key = TtlKey) and emits a
//     `CheckpointTtl` event carrying it.
//   - A verifier reads the on-chain TTL either from the `CheckpointTtl` event tail
//     or from the dynamic field via `latest_end_epoch`.
//   - The blob is alive while the current Walrus epoch < end_epoch. Republishing
//     the same bytes with more storage epochs (same blob_id/root, later end_epoch)
//     is the renewal path: an equal-seq call updates only the TTL.

/// Dynamic-field key under which an anchor's latest Walrus end_epoch is stored.
public struct TtlKey has copy, drop, store {}

/// Emitted by checkpoint_with_ttl(). Carries the same commitment as Checkpoint
/// plus the Walrus storage end_epoch for blob_id. 0 is never emitted here (the
/// caller always supplies a real end_epoch from the publisher response).
public struct CheckpointTtl has copy, drop {
    anchor_id: ID,
    blob_id: String,
    from_seq: u64,
    to_seq: u64,
    root_hash: vector<u8>,
    /// Walrus storage end epoch for blob_id. Verifiers compare against the current
    /// Walrus epoch to know whether this checkpoint's blob is still alive.
    end_epoch: u64,
    session: u64,
    ts: u64,
}

/// Commit a checkpoint AND record the blob's Walrus storage TTL (end_epoch).
/// Same invariants as checkpoint() (cap match, monotonic to_seq, 32-byte root,
/// equal-seq substitution guard). On the equal-seq path (idempotent retry or a
/// TTL renewal where the same bytes were re-stored with more epochs), the blob/root
/// must match exactly and only the recorded end_epoch advances (never decreases).
public fun checkpoint_with_ttl(
    anchor: &mut TraceAnchor,
    cap: &TraceCap,
    blob_id: String,
    from_seq: u64,
    to_seq: u64,
    root_hash: vector<u8>,
    end_epoch: u64,
    clock: &Clock,
) {
    assert!(cap.anchor_id == object::uid_to_inner(&anchor.id), ECapMismatch);
    assert!(to_seq >= anchor.entry_count, ERewind);
    assert!(root_hash.length() == 32, EBadHashLength);

    if (to_seq == anchor.entry_count && anchor.entry_count > 0) {
        // Idempotent-retry / RENEWAL path: blob/root must match exactly; the TTL
        // may advance (republish of identical bytes with more storage epochs).
        assert!(blob_id == anchor.latest_blob_id, EEqualSeqSubstitution);
        assert!(root_hash == anchor.root_hash, EEqualSeqSubstitution);
        set_end_epoch_forward(anchor, end_epoch);
    } else {
        anchor.entry_count = to_seq;
        anchor.root_hash = root_hash;
        anchor.latest_blob_id = blob_id;
        set_end_epoch(anchor, end_epoch);
    };

    event::emit(CheckpointTtl {
        anchor_id: cap.anchor_id,
        blob_id: anchor.latest_blob_id,
        from_seq,
        to_seq,
        root_hash: anchor.root_hash,
        end_epoch: latest_end_epoch(anchor),
        session: anchor.session_count,
        ts: clock.timestamp_ms(),
    });
}

/// Set the anchor's recorded end_epoch (forward checkpoint: always overwrite).
fun set_end_epoch(anchor: &mut TraceAnchor, end_epoch: u64) {
    if (df::exists_(&anchor.id, TtlKey {})) {
        let slot: &mut u64 = df::borrow_mut(&mut anchor.id, TtlKey {});
        *slot = end_epoch;
    } else {
        df::add(&mut anchor.id, TtlKey {}, end_epoch);
    }
}

/// Advance the recorded end_epoch only if the new value is later (renewal path).
fun set_end_epoch_forward(anchor: &mut TraceAnchor, end_epoch: u64) {
    if (df::exists_(&anchor.id, TtlKey {})) {
        let slot: &mut u64 = df::borrow_mut(&mut anchor.id, TtlKey {});
        if (end_epoch > *slot) { *slot = end_epoch; };
    } else {
        df::add(&mut anchor.id, TtlKey {}, end_epoch);
    }
}

/// Read the anchor's recorded Walrus end_epoch. 0 if no TTL has been recorded
/// (the anchor's head was committed via the legacy checkpoint() path).
public fun latest_end_epoch(anchor: &TraceAnchor): u64 {
    if (df::exists_(&anchor.id, TtlKey {})) {
        *df::borrow<TtlKey, u64>(&anchor.id, TtlKey {})
    } else {
        0
    }
}

/// Bump the session counter and emit a SessionStart event. Must be called with
/// the matching TraceCap. Typically called when the agent process starts up after
/// a crash or deliberate restart.
public fun start_session(
    anchor: &mut TraceAnchor,
    cap: &TraceCap,
    clock: &Clock,
) {
    assert!(cap.anchor_id == object::uid_to_inner(&anchor.id), ECapMismatch);
    anchor.session_count = anchor.session_count + 1;

    event::emit(SessionStart {
        anchor_id: cap.anchor_id,
        session: anchor.session_count,
        ts: clock.timestamp_ms(),
    });
}

// ---- read-only accessors (for tests and SDK object reads) ----

public fun anchor_id(a: &TraceAnchor): ID { object::uid_to_inner(&a.id) }
public fun owner(a: &TraceAnchor): address { a.owner }
public fun agent_id(a: &TraceAnchor): &String { &a.agent_id }
public fun entry_count(a: &TraceAnchor): u64 { a.entry_count }
public fun root_hash(a: &TraceAnchor): &vector<u8> { &a.root_hash }
public fun latest_blob_id(a: &TraceAnchor): &String { &a.latest_blob_id }
public fun session_count(a: &TraceAnchor): u64 { a.session_count }
public fun created_ms(a: &TraceAnchor): u64 { a.created_ms }
public fun cap_anchor_id(c: &TraceCap): ID { c.anchor_id }
