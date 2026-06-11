# Walrus S1 Spike Index

This directory contains all artifacts and findings from the Walrus round-trip spike (S1) executed on 2026-06-10 as part of MemTrace BUILD-PLAN Phase 0.

## Files

### Test Data
- `test-trace.jsonl` - 51-entry test trace (16KB). Follows PRD 4.1 data model with realistic DeFi trading agent entries.
- `test-trace-fetched.jsonl` - Retrieved copy from Walrus aggregator. Verified byte-identical to original (SHA256: 065240777d...).
- `test-1mb.jsonl` - Large payload test (1,326 entries, 1MB). Validates size limit tolerance.
- `test-1mb-fetched.jsonl` - Retrieved copy from aggregator. Verified byte-identical (SHA256: 30d2800b34...).

### Reports
- `RESULTS.txt` - Concise summary of spike outcome (pass/fail status, blob IDs, key findings).
- `SPIKE-S1-REPORT.md` - Comprehensive technical report with test procedures, encoding analysis, SDK comparison, quirks, and implementation recommendations.
- `sdk-comparison.md` - Detailed analysis of @mysten/walrus SDK vs raw HTTP (curl) approach.

## Key Results

### Objective: Verify Walrus testnet round-trip capability
**Status: PASS**

- 16KB JSONL published and fetched: ✓ Byte-identical
- 1MB JSONL published and fetched: ✓ Byte-identical
- No size limits observed (up to 1MB tested)
- Latency acceptable (~10s for 1MB, ~3s for 16KB)

### Objective: Determine SDK vs raw HTTP
**Decision: Use raw HTTP**

- Raw HTTP: 4 lines, zero dependencies, proven working
- @mysten/walrus SDK: Blocked by NVM failure in environment; deferred to Phase 2
- Recommendation: Implement fetch-based wrapper for MVP

### Objective: Confirm blob ID encoding
**Finding: Base64-URL (RFC 4648)**

- Format: A-Za-z0-9-_ (URL-safe)
- Example: `tZXVxMmz7HxVO0eY43sJ-YI8CW3IZZkFcpNKHOGHk8Q` (16KB)
- Example: `BGy4rRKIAYIcUp3bKOvugg5pXQNKk9ja5i2xIR4JrBw` (1MB)
- Works directly in URL: `GET /v1/blobs/{blobId}` (no encoding needed)

## Implementation Path

1. **Phase 1 (Move):** Store `blobId` as String in TraceAnchor.latest_blob_id
2. **Phase 2 (SDK):** Implement fetch-based walrus.ts wrapper
   ```typescript
   const response = await fetch(`${PUBLISHER}/v1/blobs?epochs=15`, {
     method: "PUT",
     body: jsonlBuffer,
   });
   const blobId = response.json().newlyCreated.blobObject.blobId;
   ```
3. **Phase 3+:** Optionally migrate to @mysten/walrus SDK for convenience

## References

- PRD section 13 (questions 2, 3) - Updated with spike findings
- KNOWN-RPC-ISSUES.md (entries 3, 4) - Marked verified
- `spikes/walrus/` - Full spike directory
- BUILD-PLAN.md Phase 0 - Gate G0 entry criteria

## Gate Status

Gate G0 (Phase 0 completion): **GREEN**

All spike objectives met. No fallback decisions needed. Proceed to Phase 1.
