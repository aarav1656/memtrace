#[test_only]
module memtrace::trace_tests;

use memtrace::trace::{
    Self,
    TraceAnchor,
    TraceCap,
};
use sui::clock;
use sui::test_scenario::{Self as ts};

// ---- helpers ----

const ALICE: address = @0xa11ce;
const BOB:   address = @0xb0b;

/// 32 non-zero bytes - valid root hash for tests.
fun root_hash_1(): vector<u8> {
    let mut v: vector<u8> = vector[];
    let mut i: u64 = 0;
    while (i < 32) {
        v.push_back((i as u8) + 1u8);
        i = i + 1;
    };
    v
}

/// A second valid 32-byte root hash, distinct from root_hash_1().
fun root_hash_2(): vector<u8> {
    let mut v: vector<u8> = vector[];
    let mut i: u64 = 0;
    while (i < 32) {
        v.push_back((i as u8) + 100u8);
        i = i + 1;
    };
    v
}

// ---- positive paths ----

#[test]
fun test_create_produces_anchor_and_cap() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(
            std::string::utf8(b"leash-relay-mainnet"),
            &clk,
            ts::ctx(&mut sc),
        );
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        // Alice should own a TraceCap.
        assert!(ts::has_most_recent_for_sender<TraceCap>(&sc), 0);
        // A TraceAnchor should exist as a shared object.
        assert!(ts::has_most_recent_shared<TraceAnchor>(), 1);
    };
    ts::end(sc);
}

#[test]
fun test_checkpoint_updates_anchor_fields() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(
            std::string::utf8(b"test-agent"),
            &clk,
            ts::ctx(&mut sc),
        );
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));

        trace::checkpoint(
            &mut anchor,
            &cap,
            std::string::utf8(b"tZXVxMmz7HxVO0eY43sJ-YI8CW3IZZkFcpNKHOGHk8Q"),
            0,   // from_seq
            10,  // to_seq
            root_hash_1(),
            &clk,
        );

        assert!(trace::entry_count(&anchor) == 10, 0);
        assert!(trace::root_hash(&anchor) == &root_hash_1(), 1);

        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

#[test]
fun test_checkpoint_allows_equal_seq_idempotent_retry() {
    // Checkpoint with to_seq == entry_count is allowed (idempotent retry).
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"agent-retry"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));

        // First checkpoint: advances to 5.
        trace::checkpoint(
            &mut anchor, &cap,
            std::string::utf8(b"blob-1"),
            0, 5, root_hash_1(), &clk,
        );
        // Second call with same to_seq == 5 == entry_count AND identical
        // blob/root: idempotent retry, must not abort, must not change state.
        trace::checkpoint(
            &mut anchor, &cap,
            std::string::utf8(b"blob-1"),
            0, 5, root_hash_1(), &clk,
        );

        assert!(trace::entry_count(&anchor) == 5, 0);
        assert!(*trace::latest_blob_id(&anchor) == std::string::utf8(b"blob-1"), 1);
        assert!(*trace::root_hash(&anchor) == root_hash_1(), 2);

        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

/// EEqualSeqSubstitution (code 3): at equal seq, a DIFFERENT blob_id is rejected.
/// A TraceCap holder must not be able to re-point the anchor at an arbitrary blob
/// without advancing the entry counter. This is the core "verify without operator
/// cooperation" guarantee: the committed blob/root cannot be swapped silently.
#[test]
#[expected_failure(abort_code = memtrace::trace::EEqualSeqSubstitution)]
fun test_checkpoint_rejects_equal_seq_blob_substitution() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"agent-sub"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));

        // Establish a checkpoint at seq 5 committing to blob-1.
        trace::checkpoint(
            &mut anchor, &cap,
            std::string::utf8(b"blob-1"),
            0, 5, root_hash_1(), &clk,
        );

        // Attempt to substitute a DIFFERENT blob at the SAME seq 5: must abort
        // with EEqualSeqSubstitution (no advance, different blob).
        trace::checkpoint(
            &mut anchor, &cap,
            std::string::utf8(b"blob-EVIL"),
            0, 5, root_hash_1(), &clk,
        );

        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

/// EEqualSeqSubstitution (code 3): at equal seq, a DIFFERENT root_hash is rejected
/// even when the blob_id is unchanged. Covers root-only tampering.
#[test]
#[expected_failure(abort_code = memtrace::trace::EEqualSeqSubstitution)]
fun test_checkpoint_rejects_equal_seq_root_substitution() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"agent-sub2"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));

        trace::checkpoint(
            &mut anchor, &cap,
            std::string::utf8(b"blob-1"),
            0, 5, root_hash_1(), &clk,
        );

        // Same blob, same seq, but a different root_hash: must abort.
        trace::checkpoint(
            &mut anchor, &cap,
            std::string::utf8(b"blob-1"),
            0, 5, root_hash_2(), &clk,
        );

        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

#[test]
fun test_start_session_increments_count() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"session-agent"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));

        assert!(trace::session_count(&anchor) == 0, 0);
        trace::start_session(&mut anchor, &cap, &clk);
        assert!(trace::session_count(&anchor) == 1, 1);
        trace::start_session(&mut anchor, &cap, &clk);
        assert!(trace::session_count(&anchor) == 2, 2);

        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

#[test]
fun test_sequential_checkpoints_advance_entry_count() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"seq-agent"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));

        trace::checkpoint(&mut anchor, &cap, std::string::utf8(b"b1"), 0, 100, root_hash_1(), &clk);
        assert!(trace::entry_count(&anchor) == 100, 0);

        trace::checkpoint(&mut anchor, &cap, std::string::utf8(b"b2"), 100, 250, root_hash_1(), &clk);
        assert!(trace::entry_count(&anchor) == 250, 1);

        trace::checkpoint(&mut anchor, &cap, std::string::utf8(b"b3"), 250, 251, root_hash_1(), &clk);
        assert!(trace::entry_count(&anchor) == 251, 2);

        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

// ---- Walrus TTL (end_epoch) tests ----

/// checkpoint_with_ttl records the blob's Walrus end_epoch on-chain (dynamic field)
/// readable via latest_end_epoch, while advancing the anchor like a normal checkpoint.
#[test]
fun test_checkpoint_with_ttl_records_end_epoch() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"ttl-agent"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));

        // No TTL recorded before the first ttl checkpoint.
        assert!(trace::latest_end_epoch(&anchor) == 0, 0);

        trace::checkpoint_with_ttl(
            &mut anchor, &cap,
            std::string::utf8(b"blob-ttl"),
            0, 10, root_hash_1(), 437, &clk,
        );

        assert!(trace::entry_count(&anchor) == 10, 1);
        assert!(*trace::latest_blob_id(&anchor) == std::string::utf8(b"blob-ttl"), 2);
        assert!(trace::latest_end_epoch(&anchor) == 437, 3);

        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

/// RENEWAL: at equal seq, the same blob/root with a LATER end_epoch advances only
/// the recorded TTL (the renewal path) and never decreases it.
#[test]
fun test_checkpoint_with_ttl_renewal_advances_epoch() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"ttl-renew-agent"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));

        // Forward checkpoint: TTL 437.
        trace::checkpoint_with_ttl(
            &mut anchor, &cap,
            std::string::utf8(b"blob-1"),
            0, 5, root_hash_1(), 437, &clk,
        );
        assert!(trace::latest_end_epoch(&anchor) == 437, 0);

        // Renewal at equal seq with same blob/root but LATER end_epoch 442:
        // counter and blob/root unchanged, TTL advances.
        trace::checkpoint_with_ttl(
            &mut anchor, &cap,
            std::string::utf8(b"blob-1"),
            0, 5, root_hash_1(), 442, &clk,
        );
        assert!(trace::entry_count(&anchor) == 5, 1);
        assert!(*trace::latest_blob_id(&anchor) == std::string::utf8(b"blob-1"), 2);
        assert!(trace::latest_end_epoch(&anchor) == 442, 3);

        // A renewal with an EARLIER end_epoch must NOT decrease the recorded TTL.
        trace::checkpoint_with_ttl(
            &mut anchor, &cap,
            std::string::utf8(b"blob-1"),
            0, 5, root_hash_1(), 400, &clk,
        );
        assert!(trace::latest_end_epoch(&anchor) == 442, 4);

        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

/// The TTL renewal path keeps the EEqualSeqSubstitution guard: a DIFFERENT blob at
/// equal seq aborts even with a later end_epoch (a later TTL cannot license a swap).
#[test]
#[expected_failure(abort_code = memtrace::trace::EEqualSeqSubstitution)]
fun test_checkpoint_with_ttl_rejects_equal_seq_blob_substitution() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"ttl-sub-agent"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));

        trace::checkpoint_with_ttl(
            &mut anchor, &cap,
            std::string::utf8(b"blob-1"),
            0, 5, root_hash_1(), 437, &clk,
        );
        // Different blob at equal seq with a LATER end_epoch: must still abort.
        trace::checkpoint_with_ttl(
            &mut anchor, &cap,
            std::string::utf8(b"blob-EVIL"),
            0, 5, root_hash_1(), 999, &clk,
        );

        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

// ---- negative tests: one per abort code ----

/// ECapMismatch (code 0): a foreign cap (from a different anchor) is rejected.
/// Strategy: Alice creates anchor-A; Bob creates anchor-B. Alice's cap_a is used
/// against anchor-B, which must abort with ECapMismatch.
#[test]
#[expected_failure(abort_code = memtrace::trace::ECapMismatch)]
fun test_checkpoint_rejects_foreign_cap() {
    let mut sc = ts::begin(ALICE);
    {
        // Alice creates anchor-A.
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"anchor-A"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, BOB);
    {
        // Bob creates anchor-B.
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"anchor-B"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        // anchor-B is the most recently shared object.
        let mut anchor_b = ts::take_shared<TraceAnchor>(&sc);
        // cap_a belongs to Alice (matches anchor-A).
        let cap_a = ts::take_from_sender<TraceCap>(&sc);
        let clk   = clock::create_for_testing(ts::ctx(&mut sc));

        // cap_a.anchor_id == anchor-A != anchor-B => ECapMismatch
        trace::checkpoint(
            &mut anchor_b, &cap_a,
            std::string::utf8(b"blob"),
            0, 1, root_hash_1(), &clk,
        );

        clock::destroy_for_testing(clk);
        ts::return_shared(anchor_b);
        ts::return_to_sender(&sc, cap_a);
    };
    ts::end(sc);
}

/// ERewind (code 1): to_seq < entry_count is rejected.
#[test]
#[expected_failure(abort_code = memtrace::trace::ERewind)]
fun test_checkpoint_rejects_rewind() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"rewind-agent"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));

        // Advance to 100.
        trace::checkpoint(&mut anchor, &cap, std::string::utf8(b"b1"), 0, 100, root_hash_1(), &clk);
        // Attempt to rewind to 50: must abort with ERewind.
        trace::checkpoint(&mut anchor, &cap, std::string::utf8(b"b2"), 0, 50, root_hash_1(), &clk);

        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

/// EBadHashLength (code 2): root_hash not 32 bytes is rejected.
#[test]
#[expected_failure(abort_code = memtrace::trace::EBadHashLength)]
fun test_checkpoint_rejects_bad_hash_length() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"hash-agent"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));

        // 16 bytes instead of 32: must abort with EBadHashLength.
        let short_hash = x"deadbeefdeadbeefdeadbeefdeadbeef";
        trace::checkpoint(
            &mut anchor, &cap,
            std::string::utf8(b"blob"),
            0, 1, short_hash, &clk,
        );

        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

// ---- Fork / rollback (branching memory) tests ----

/// fork() creates a NEW child anchor carrying lineage (parent_anchor_id, at_seq) to the
/// parent, recorded on-chain (is_fork + forked_from). The parent is NOT mutated and the
/// child starts at entry_count 0 with its own cap.
#[test]
fun test_fork_creates_child_with_parent_ref() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"parent-agent"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    // Advance the parent to seq 40 so we can fork from real history.
    ts::next_tx(&mut sc, ALICE);
    let parent_id;
    let child_id;
    {
        let mut parent = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));

        trace::checkpoint(&mut parent, &cap, std::string::utf8(b"p-blob"), 0, 40, root_hash_1(), &clk);
        parent_id = trace::anchor_id(&parent);

        // Fork at seq 40 -> brand-new child anchor + child cap to sender.
        trace::fork(&parent, &cap, 40, std::string::utf8(b"child-path-B"), &clk, ts::ctx(&mut sc));

        // Parent untouched by the fork.
        assert!(trace::entry_count(&parent) == 40, 0);
        assert!(!trace::is_fork(&parent), 1);

        clock::destroy_for_testing(clk);
        ts::return_shared(parent);
        ts::return_to_sender(&sc, cap);
    };
    // Resolve the child anchor id: ALICE now holds two caps (parent + child). The child
    // cap is the one whose anchor_id != parent_id. take ordering is not relied upon.
    ts::next_tx(&mut sc, ALICE);
    {
        let cap_x = ts::take_from_sender<TraceCap>(&sc);
        let cap_y = ts::take_from_sender<TraceCap>(&sc);
        let ax = trace::cap_anchor_id(&cap_x);
        let ay = trace::cap_anchor_id(&cap_y);
        child_id = if (ax == parent_id) { ay } else { ax };
        ts::return_to_sender(&sc, cap_x);
        ts::return_to_sender(&sc, cap_y);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let child = ts::take_shared_by_id<TraceAnchor>(&sc, child_id);
        assert!(trace::is_fork(&child), 2);
        let (pid, at) = trace::forked_from(&child);
        assert!(pid == parent_id, 3);
        assert!(at == 40, 4);
        assert!(trace::entry_count(&child) == 0, 5);
        assert!(*trace::agent_id(&child) == std::string::utf8(b"child-path-B"), 6);
        // Sender received a child cap matching the child anchor.
        assert!(ts::has_most_recent_for_sender<TraceCap>(&sc), 7);
        ts::return_shared(child);
    };
    ts::end(sc);
}

/// The child cap is the authority for the child; the child accepts its own checkpoints
/// and remains an independent monotonic chain.
#[test]
fun test_forked_child_accepts_own_checkpoints() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"parent2"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let parent = ts::take_shared<TraceAnchor>(&sc);
        let cap    = ts::take_from_sender<TraceCap>(&sc);
        let clk    = clock::create_for_testing(ts::ctx(&mut sc));
        trace::fork(&parent, &cap, 0, std::string::utf8(b"branch"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
        ts::return_shared(parent);
        ts::return_to_sender(&sc, cap);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut child   = ts::take_shared<TraceAnchor>(&sc);
        let child_cap   = ts::take_from_sender<TraceCap>(&sc);
        let clk         = clock::create_for_testing(ts::ctx(&mut sc));
        assert!(trace::cap_anchor_id(&child_cap) == trace::anchor_id(&child), 0);
        trace::checkpoint(&mut child, &child_cap, std::string::utf8(b"c-blob"), 0, 7, root_hash_2(), &clk);
        assert!(trace::entry_count(&child) == 7, 1);
        clock::destroy_for_testing(clk);
        ts::return_shared(child);
        ts::return_to_sender(&sc, child_cap);
    };
    ts::end(sc);
}

/// fork() with a foreign cap (parent cap from a different anchor) aborts ECapMismatch.
#[test]
#[expected_failure(abort_code = memtrace::trace::ECapMismatch)]
fun test_fork_rejects_foreign_cap() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"fork-A"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, BOB);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"fork-B"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let parent_b = ts::take_shared<TraceAnchor>(&sc); // anchor-B (Bob's)
        let cap_a    = ts::take_from_sender<TraceCap>(&sc); // Alice's cap (anchor-A)
        let clk      = clock::create_for_testing(ts::ctx(&mut sc));
        trace::fork(&parent_b, &cap_a, 0, std::string::utf8(b"x"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
        ts::return_shared(parent_b);
        ts::return_to_sender(&sc, cap_a);
    };
    ts::end(sc);
}

/// fork() at a seq beyond the parent's head aborts ERollbackBeyondHead.
#[test]
#[expected_failure(abort_code = memtrace::trace::ERollbackBeyondHead)]
fun test_fork_rejects_at_seq_beyond_head() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"fork-head"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut parent = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));
        trace::checkpoint(&mut parent, &cap, std::string::utf8(b"b"), 0, 10, root_hash_1(), &clk);
        // Fork at 11 > head 10: abort.
        trace::fork(&parent, &cap, 11, std::string::utf8(b"x"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
        ts::return_shared(parent);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

/// rollback_checkpoint() advances the chain (append-only, no truncation) AND records
/// rolled_back_to_seq on-chain. entry_count only grows.
#[test]
fun test_rollback_appends_without_truncation() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"rb-agent"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));

        // Build history to seq 50.
        trace::checkpoint(&mut anchor, &cap, std::string::utf8(b"b1"), 0, 50, root_hash_1(), &clk);
        assert!(trace::entry_count(&anchor) == 50, 0);
        assert!(trace::rolled_back_to_seq(&anchor) == 0, 1);

        // Roll back reasoning to seq 30 while APPENDING new head 51 (never truncates).
        trace::rollback_checkpoint(
            &mut anchor, &cap,
            std::string::utf8(b"b2"), 50, 51, root_hash_2(), 30, &clk,
        );
        // Physical chain GREW; it did not shrink to 30.
        assert!(trace::entry_count(&anchor) == 51, 2);
        assert!(*trace::latest_blob_id(&anchor) == std::string::utf8(b"b2"), 3);
        assert!(trace::rolled_back_to_seq(&anchor) == 30, 4);

        // A later rollback overwrites the recorded marker; chain still only grows.
        trace::rollback_checkpoint(
            &mut anchor, &cap,
            std::string::utf8(b"b3"), 51, 60, root_hash_1(), 45, &clk,
        );
        assert!(trace::entry_count(&anchor) == 60, 5);
        assert!(trace::rolled_back_to_seq(&anchor) == 45, 6);

        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

/// rollback_checkpoint() keeps ERewind: to_seq < entry_count is rejected (no physical
/// rewind even when expressing a logical rollback).
#[test]
#[expected_failure(abort_code = memtrace::trace::ERewind)]
fun test_rollback_rejects_physical_rewind() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"rb-rewind"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));
        trace::checkpoint(&mut anchor, &cap, std::string::utf8(b"b"), 0, 50, root_hash_1(), &clk);
        // to_seq 40 < head 50: ERewind even though it's a rollback op.
        trace::rollback_checkpoint(
            &mut anchor, &cap,
            std::string::utf8(b"b2"), 50, 40, root_hash_2(), 30, &clk,
        );
        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

/// rollback to a seq the chain never reached aborts ERollbackBeyondHead.
#[test]
#[expected_failure(abort_code = memtrace::trace::ERollbackBeyondHead)]
fun test_rollback_rejects_beyond_head() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"rb-beyond"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));
        trace::checkpoint(&mut anchor, &cap, std::string::utf8(b"b"), 0, 20, root_hash_1(), &clk);
        // rolled_back_to_seq 25 > head 20: abort.
        trace::rollback_checkpoint(
            &mut anchor, &cap,
            std::string::utf8(b"b2"), 20, 30, root_hash_2(), 25, &clk,
        );
        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

/// The rollback path keeps the EEqualSeqSubstitution guard: an equal-seq call with a
/// different blob still aborts (a rollback cannot license a silent blob swap).
#[test]
#[expected_failure(abort_code = memtrace::trace::EEqualSeqSubstitution)]
fun test_rollback_rejects_equal_seq_substitution() {
    let mut sc = ts::begin(ALICE);
    {
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"rb-sub"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        let mut anchor = ts::take_shared<TraceAnchor>(&sc);
        let cap        = ts::take_from_sender<TraceCap>(&sc);
        let clk        = clock::create_for_testing(ts::ctx(&mut sc));
        trace::checkpoint(&mut anchor, &cap, std::string::utf8(b"blob-1"), 0, 5, root_hash_1(), &clk);
        // Equal seq 5, different blob, dressed up as a rollback: still EEqualSeqSubstitution.
        trace::rollback_checkpoint(
            &mut anchor, &cap,
            std::string::utf8(b"blob-EVIL"), 0, 5, root_hash_1(), 3, &clk,
        );
        clock::destroy_for_testing(clk);
        ts::return_shared(anchor);
        ts::return_to_sender(&sc, cap);
    };
    ts::end(sc);
}

/// ECapMismatch for start_session: a cap from a different anchor is rejected.
/// Strategy: Alice creates anchor-X; Bob creates anchor-Y. Alice's cap_x is used
/// against anchor-Y, which must abort with ECapMismatch.
#[test]
#[expected_failure(abort_code = memtrace::trace::ECapMismatch)]
fun test_start_session_rejects_foreign_cap() {
    let mut sc = ts::begin(ALICE);
    {
        // Alice creates anchor-X.
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"anchor-X"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, BOB);
    {
        // Bob creates anchor-Y.
        let clk = clock::create_for_testing(ts::ctx(&mut sc));
        trace::create(std::string::utf8(b"anchor-Y"), &clk, ts::ctx(&mut sc));
        clock::destroy_for_testing(clk);
    };
    ts::next_tx(&mut sc, ALICE);
    {
        // anchor-Y is the most recently shared object.
        let mut anchor_y = ts::take_shared<TraceAnchor>(&sc);
        // cap_x belongs to Alice (matches anchor-X).
        let cap_x        = ts::take_from_sender<TraceCap>(&sc);
        let clk          = clock::create_for_testing(ts::ctx(&mut sc));

        // cap_x.anchor_id == anchor-X != anchor-Y => ECapMismatch
        trace::start_session(&mut anchor_y, &cap_x, &clk);

        clock::destroy_for_testing(clk);
        ts::return_shared(anchor_y);
        ts::return_to_sender(&sc, cap_x);
    };
    ts::end(sc);
}
