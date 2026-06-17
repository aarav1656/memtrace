/// seal_policy.move: Seal-gated trace segment access control for MemTrace.
///
/// Deployed as a STANDALONE package (version 1) because the Seal SDK requires
/// the access-policy package to be at version 1 (original deploy, not upgrade).
///
/// Pattern: allowlist (adapted from MystenLabs/seal whitelist.move).
///
/// Design:
///   - A TracePolicy is a shared object managed by a TracePolicyCap.
///   - The policy stores an allowlist of addresses (owner + optional auditors).
///   - `seal_approve` checks: id prefix matches the policy object ID, AND
///     the caller is in the allowlist.
///   - Key-id format: [pkg_id][policy_object_id][any_suffix]
///
/// Usage from the SDK:
///   1. Deploy this standalone package.
///   2. Create a TracePolicy with `create_and_share`.
///   3. Add auditor addresses to the allowlist with `add_member`.
///   4. Encrypt each segment body with SealClient.encrypt({
///        packageId: <this package>, id: policyObjectId_bytes ++ nonce
///      })
///   5. Anyone may verify the hash chain (no decryption needed).
///   6. Only allowlisted addresses can request Seal decryption keys.
module memtrace_seal::seal_policy;

use sui::table;

// ---- error codes ----

/// Caller is not in the allowlist.
const ENoAccess: u64 = 1;
/// Cap does not match this policy.
const EInvalidCap: u64 = 2;
/// Address is already in the allowlist.
const EDuplicate: u64 = 3;
/// Address is not in the allowlist (cannot remove what is not there).
const ENotInAllowlist: u64 = 4;
/// Package version mismatch on future upgrades.
const EWrongVersion: u64 = 5;

const VERSION: u64 = 1;

// ---- objects ----

/// Shared policy object. One per trace owner (or one per anchor).
/// The id of this object forms the prefix for all Seal key-ids under this policy.
public struct TracePolicy has key {
    id: UID,
    version: u64,
    /// Addresses that may decrypt: trace owner + any named auditors.
    addresses: table::Table<address, bool>,
}

/// Capability that authorizes mutation of a TracePolicy.
public struct TracePolicyCap has key, store {
    id: UID,
    policy_id: ID,
}

// ---- construction ----

public fun create_policy(ctx: &mut TxContext): (TracePolicyCap, TracePolicy) {
    let policy = TracePolicy {
        id: object::new(ctx),
        version: VERSION,
        addresses: table::new(ctx),
    };
    let cap = TracePolicyCap {
        id: object::new(ctx),
        policy_id: object::id(&policy),
    };
    (cap, policy)
}

public fun share_policy(policy: TracePolicy) {
    transfer::share_object(policy);
}

/// Create policy, add creator to allowlist, share it, transfer cap to sender.
entry fun create_and_share(ctx: &mut TxContext) {
    let (cap, mut policy) = create_policy(ctx);
    policy.addresses.add(ctx.sender(), true);
    share_policy(policy);
    transfer::public_transfer(cap, ctx.sender());
}

// ---- allowlist management ----

public fun add_member(policy: &mut TracePolicy, cap: &TracePolicyCap, account: address) {
    assert!(cap.policy_id == object::id(policy), EInvalidCap);
    assert!(!policy.addresses.contains(account), EDuplicate);
    policy.addresses.add(account, true);
}

public fun remove_member(policy: &mut TracePolicy, cap: &TracePolicyCap, account: address) {
    assert!(cap.policy_id == object::id(policy), EInvalidCap);
    assert!(policy.addresses.contains(account), ENotInAllowlist);
    policy.addresses.remove(account);
}

// ---- Seal access control ----

/// Key format: [this_package_id][policy_object_id][any_nonce]
fun check_policy(caller: address, id: vector<u8>, policy: &TracePolicy): bool {
    assert!(policy.version == VERSION, EWrongVersion);
    let prefix = object::id(policy).to_bytes();
    let mut i = 0;
    if (prefix.length() > id.length()) {
        return false
    };
    while (i < prefix.length()) {
        if (prefix[i] != id[i]) {
            return false
        };
        i = i + 1;
    };
    policy.addresses.contains(caller)
}

/// Called by Seal key servers via dry_run_transaction_block.
/// Aborts if caller is not allowlisted. Side-effect free.
entry fun seal_approve(id: vector<u8>, policy: &TracePolicy, ctx: &TxContext) {
    assert!(check_policy(ctx.sender(), id, policy), ENoAccess);
}

// ---- read accessors ----

public fun policy_id(cap: &TracePolicyCap): ID { cap.policy_id }

public fun is_member(policy: &TracePolicy, account: address): bool {
    policy.addresses.contains(account)
}

// ---- test helpers ----

#[test_only]
public fun destroy_for_testing(policy: TracePolicy, cap: TracePolicyCap) {
    let TracePolicy { id, version: _, addresses } = policy;
    addresses.drop();
    object::delete(id);
    let TracePolicyCap { id, .. } = cap;
    object::delete(id);
}

#[test]
fun test_seal_approve_owner_only() {
    let ctx = &mut tx_context::dummy();
    let (cap, mut policy) = create_policy(ctx);
    let addr1 = @0x1;
    let addr2 = @0x2;
    policy.add_member(&cap, addr1);

    let mut valid_id = object::id(&policy).to_bytes();
    valid_id.push_back(42);

    assert!(check_policy(addr1, valid_id, &policy), 1);
    assert!(!check_policy(addr2, valid_id, &policy), 2);
    assert!(!check_policy(addr1, b"short", &policy), 3);

    policy.remove_member(&cap, addr1);
    assert!(!check_policy(addr1, valid_id, &policy), 4);

    destroy_for_testing(policy, cap);
}
