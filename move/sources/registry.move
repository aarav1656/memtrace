/// AgentRegistry: opt-in on-chain discovery of MemTrace agents.
///
/// Design intent:
///   This registry stores IDENTITY and opt-in only. An agent (anchor owner)
///   calls `register` to publish the existence of their TraceAnchor. Track-record
///   numbers (entry_count, session_count, verified-checkpoint count, error-rate,
///   avg-confidence) are NOT self-reported here; they are read directly from each
///   TraceAnchor object or recomputed client-side from Checkpoint events. This
///   keeps the registry tamper-proof: nothing the operator writes here can inflate
///   their reputation, because the reputation data lives in the anchor they cannot
///   rewrite without the monotonic invariant catching them.
///
/// This is Sui's answer to ERC-8004: an open, permissionless agent registry backed
/// by cap-gated, tamper-evident decision history rather than stake or endorsement.
module memtrace::registry;

use std::string::String;
use sui::clock::Clock;
use sui::event;
use sui::table::{Self, Table};
use memtrace::trace::{TraceAnchor, TraceCap, anchor_id as trace_anchor_id, cap_anchor_id};

// ---- named error codes ----

/// The cap presented does not match the anchor being registered.
const ECapMismatch: u64 = 0;
/// The caller is not the owner of the cap/anchor for this deregister request.
const ENotOwner: u64 = 1;
/// The anchor_id passed to deregister is not registered.
const ENotRegistered: u64 = 2;

// ---- objects ----

/// Single global shared registry. One per deployment. Created in init().
/// Stores one AgentEntry per registered anchor, keyed by anchor object ID.
/// Anyone can read the registry; only the matching TraceCap holder can write.
public struct AgentRegistry has key {
    id: UID,
    /// Map from anchor_id (object ID of the TraceAnchor) to its entry.
    agents: Table<ID, AgentEntry>,
    /// Total number of currently registered agents.
    count: u64,
}

/// Entry recorded for each registered agent.
/// Only identity / opt-in metadata. Track-record is read from the live anchor.
public struct AgentEntry has store {
    /// Object ID of the TraceAnchor (also the map key).
    anchor_id: ID,
    /// Human-readable agent identifier copied from the anchor at register time.
    /// Can be updated by re-calling register() with the matching cap.
    agent_id: String,
    /// Address that holds (or held) the TraceCap at registration time.
    owner: address,
    /// Unix milliseconds when this entry was first created.
    registered_ms: u64,
}

// ---- events ----

/// Emitted when an agent is registered or re-registered.
public struct AgentRegistered has copy, drop {
    anchor_id: ID,
    agent_id: String,
    owner: address,
    ts: u64,
}

/// Emitted when an agent is removed from the registry.
public struct AgentDeregistered has copy, drop {
    anchor_id: ID,
    ts: u64,
}

// ---- init ----

/// Called once at package publish. Creates the single shared AgentRegistry.
fun init(ctx: &mut TxContext) {
    let registry = AgentRegistry {
        id: object::new(ctx),
        agents: table::new(ctx),
        count: 0,
    };
    transfer::share_object(registry);
}

// ---- entry functions ----

/// Register (or update) an agent in the global registry.
///
/// Invariants enforced:
///   - cap.anchor_id == object id of anchor (ECapMismatch).
///
/// Idempotent: calling again with the same cap updates the agent_id entry
/// (e.g. if the human-readable name changes) without duplicating the record.
/// The registered_ms is preserved on updates (first-registration timestamp).
///
/// No admin path. The only authority is the TraceCap matching the anchor.
public fun register(
    registry: &mut AgentRegistry,
    anchor: &TraceAnchor,
    cap: &TraceCap,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    // Verify the cap matches this specific anchor.
    assert!(cap_anchor_id(cap) == trace_anchor_id(anchor), ECapMismatch);

    let aid = trace_anchor_id(anchor);
    let id_str = *memtrace::trace::agent_id(anchor);
    let owner_addr = ctx.sender();
    let ts = clock.timestamp_ms();

    if (table::contains(&registry.agents, aid)) {
        // Update: preserve original registered_ms, update mutable fields.
        let entry = table::borrow_mut(&mut registry.agents, aid);
        entry.agent_id = id_str;
        entry.owner = owner_addr;
    } else {
        // First registration.
        table::add(&mut registry.agents, aid, AgentEntry {
            anchor_id: aid,
            agent_id: id_str,
            owner: owner_addr,
            registered_ms: ts,
        });
        registry.count = registry.count + 1;
    };

    event::emit(AgentRegistered {
        anchor_id: aid,
        agent_id: id_str,
        owner: owner_addr,
        ts,
    });
}

/// Remove an agent from the registry. Only the holder of the matching TraceCap
/// may call this. The cap must match an anchor whose id is currently registered.
public fun deregister(
    registry: &mut AgentRegistry,
    cap: &TraceCap,
    anchor_id: ID,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    // Cap must match the anchor being deregistered.
    assert!(cap_anchor_id(cap) == anchor_id, ECapMismatch);

    // Entry must exist.
    assert!(table::contains(&registry.agents, anchor_id), ENotRegistered);

    // The sender must match the recorded owner.
    {
        let entry = table::borrow(&registry.agents, anchor_id);
        assert!(entry.owner == ctx.sender(), ENotOwner);
    };

    let AgentEntry { anchor_id: _, agent_id: _, owner: _, registered_ms: _ } =
        table::remove(&mut registry.agents, anchor_id);
    registry.count = registry.count - 1;

    event::emit(AgentDeregistered {
        anchor_id,
        ts: clock.timestamp_ms(),
    });
}

// ---- read-only accessors ----

/// Returns the number of currently registered agents.
public fun count(registry: &AgentRegistry): u64 {
    registry.count
}

/// Returns true if the given anchor_id is registered.
public fun is_registered(registry: &AgentRegistry, anchor_id: ID): bool {
    table::contains(&registry.agents, anchor_id)
}

/// Returns the AgentEntry for the given anchor_id.
/// Aborts (TableNotFound) if the anchor is not registered; callers should
/// check is_registered first or use event queries to enumerate registered ids.
public fun entry(registry: &AgentRegistry, anchor_id: ID): &AgentEntry {
    table::borrow(&registry.agents, anchor_id)
}

/// Accessors for AgentEntry fields.
public fun entry_anchor_id(e: &AgentEntry): ID { e.anchor_id }
public fun entry_agent_id(e: &AgentEntry): &String { &e.agent_id }
public fun entry_owner(e: &AgentEntry): address { e.owner }
public fun entry_registered_ms(e: &AgentEntry): u64 { e.registered_ms }

/// Registry object id (for SDK lookups).
public fun registry_id(registry: &AgentRegistry): ID {
    object::uid_to_inner(&registry.id)
}

// ---- test-only init bypass ----

#[test_only]
/// Expose init for test scenarios (test_scenario cannot call init directly).
public fun init_for_testing(ctx: &mut TxContext) {
    init(ctx);
}
