# Walrus SDK vs Raw HTTP Comparison

## Round-trip Test Results (2026-06-10)

### Raw HTTP (curl)
**Success.** Published 16KB JSONL file to Walrus testnet, retrieved and byte-verified identical.

- **Blob ID returned:** `tZXVxMmz7HxVO0eY43sJ-YI8CW3IZZkFcpNKHOGHk8Q` (base64url encoding)
- **Publisher response shape:**
  ```json
  {
    "newlyCreated": {
      "blobObject": {
        "id": "0x3c187f82...",         // Sui object ID (hex)
        "blobId": "tZXVxMmz7HxVO0eY43sJ-YI8CW3IZZkFcpNKHOGHk8Q",  // base64url string
        "registeredEpoch": 424,
        "size": 13820,
        "encodingType": "RS2",
        "certifiedEpoch": null,
        "storage": { /* details */ },
        "deletable": true
      },
      "resourceOperation": { /* ... */ },
      "cost": 3284694
    }
  }
  ```
- **Aggregator fetch URL:** `https://aggregator.walrus-testnet.walrus.space/v1/blobs/<blobId>`
- **Byte equality:** ✓ SHA256 matches (065240777d008a1b...)

### Lines of Code (Raw HTTP)
```bash
curl -X PUT "https://publisher.walrus-testnet.walrus.space/v1/blobs?epochs=15" \
  --data-binary @file.jsonl \
  -H "Content-Type: application/octet-stream" | jq .
```
**4 lines.** No SDK dependency. Pure HTTP.

### @mysten/walrus SDK
**Blocker.** Node package manager not accessible in current environment (NVM initialization failure).
**Decision:** Proceed with raw HTTP approach; SDK comparison deferred to Phase 2 integration.

## Encoding Findings

1. **Blob ID format:** Base64-URL (RFC 4648) without padding. Same string works in aggregator URL paths.
   - Can be used directly: `GET /v1/blobs/{blobId}`
   - No URL encoding needed (base64url already URL-safe: `-_` instead of `+/`)

2. **Response shape:** Publisher returns `{ newlyCreated: { blobObject: { ... } } }` on 201-ish success.
   - Extract field: `response.newlyCreated.blobObject.blobId`
   - The hex `id` field is a Sui object ID for on-chain tracking; SDK uses the `blobId` string for fetching.

3. **Epoch configuration:** Parameter `?epochs=15` sets retention. Publisher confirms in response (`endEpoch: registeredEpoch + epochs`).

## Failure Mode Testing (Planned Phase 2)

- [ ] 1MB payload size probe (current test is 16KB)
- [ ] Network timeouts and retry logic
- [ ] Rate limiting (if any)
- [ ] Concurrent publishes

## Recommendation

**Use raw HTTP for MVP Phase 0-2:**
- Fewer dependencies (no Node SDK blocker)
- Simpler error handling (standard HTTP status codes)
- Testable without npm/pnpm in restricted envs
- Migrate to SDK if performance/convenience proves necessary

Fallback to SDK when TS SDK integration is truly needed (Phase 2 SDK module).
