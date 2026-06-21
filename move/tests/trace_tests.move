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
