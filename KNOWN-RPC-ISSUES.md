# Known RPC / external-service quirks

Read this before wiring any Walrus, Sui, or MemWal call. Add an entry the moment you discover a quirk; future agents read this first.

## Inherited from the Leash build (same testnet, proven)

1. **Sui testnet indexer lag.** Event queries and object reads can trail tx finality by seconds. All reads that follow a write go through a retry helper tolerant of "not found" for ~10s.
2. **DeepBook SDK `simulateTransaction` BCS bug** (only relevant to the Leash adapter if it ever builds PTBs): use the `devInspectTransactionBlock` workaround pattern from the Leash relay. The MemTrace adapter should not need PTB simulation at all.

## Verified during Day 1 spikes S1 (2026-06-10)

3. **Walrus publisher blob ID encoding.** ✓ Confirmed. Returned as base64url string (RFC 4648, no padding) in response field `newlyCreated.blobObject.blobId`. Example: `tZXVxMmz7HxVO0eY43sJ-YI8CW3IZZkFcpNKHOGHk8Q` (16KB test) and `BGy4rRKIAYIcUp3bKOvugg5pXQNKk9ja5i2xIR4JrBw` (1MB test). Same string works directly in aggregator URL `GET /v1/blobs/<blobId>` without URL encoding. Round-trip verified: byte-for-byte match on retrieval (SHA256).
4. **Walrus testnet publisher rate limits / max blob size.** ✓ No limits observed. Successfully published and verified 1MB JSONL blob (1,000,236 bytes). Publish latency ~10s for 1MB. No 429s, 413s, or timeouts. Test data in `/spikes/walrus/test-trace.jsonl` (16KB) and `test-1mb.jsonl` (1MB); both round-tripped.

## Verified during Day 1 spike S2 (2026-06-10)

5. **MemWal network support: mainnet-only.** The hosted relayer at `https://relayer.memwal.ai` returns `network=mainnet` in its `/config` response. The MemWal Move package (`0xcee7a6fd8de52ce645c38332bde23d4a30fd9426bc4681409733dd50958a24c6`) is NOT deployed on Sui testnet (sui_getObject returns `{"code":"notExists"}`). The SDK `createAccount` call accepts `suiNetwork: "testnet"` but there is nothing to call there. Account topology: `TraceAnchor` and Walrus blobs live on Sui testnet / Walrus testnet (P0); MemWal account must be created on Sui mainnet (P1, deferred until mainnet SUI is funded). `createAccount` attempt on mainnet failed with "No valid gas coins found for the transaction" (active address has 0 mainnet SUI). `generateDelegateKey()` succeeded locally; MEMWAL_KEY is in `.env`. The two layers are independent: P0 ships without a MemWal account.
   - mainnet packageId: `0xcee7a6fd8de52ce645c38332bde23d4a30fd9426bc4681409733dd50958a24c6`
   - mainnet AccountRegistry (registryId): `0x0da982cefa26864ae834a8a0504b904233d49e20fcc17c373c8bed99c75a7edd` (discovered from `AccountCreated` event input objects on mainnet)
   - SDK note: `@mysten/sui v2.6+` removed the global SuiClient singleton; pass `suiClient: new SuiJsonRpcClient(...)` explicitly to `createAccount`. The keystore base64 key must be encoded to bech32 via `encodeSuiPrivateKey(privBytes, "ED25519")` before passing as `suiPrivateKey`.

6. **MemWal relayer version and SDK pin.** Pinned at `@mysten-incubation/memwal@0.0.7` (exact, no caret in package.json). Relayer health response (re-confirmed 2026-06-11): `{"status":"ok","version":"0.1.0","relayerVersion":"0.1.0","apiVersion":"1.0.0","minSupportedSdk":{"typescript":"0.0.4","python":"0.1.0","mcp":"0.0.1"},"featureFlags":{"auth.accountBoundNonce":true,"auth.sealSessionHeader":true,"config.publicDeploymentMetadata":true,"remember.asyncJobs":true,"remember.bulk":true,"runtime.versionEndpoint":true},"mode":"production","build":{"commit":"34aa39603e368cb3f81690d2645fd1946c02ac19"},"prompt_versions":{"extract":"extract.v6","ask":"ask.v1"}}`. Note: header `x-delegate-key` is deprecated since API 1.0.0; use `x-seal-session` for relayer-managed SEAL decrypt flows. `SEAL_KEY_SERVERS` env var deprecated; use `SEAL_SERVER_CONFIGS`. `prompt_versions` field is new (appeared 2026-06-11), read-only metadata about server-side prompts.

## Verified during Phase 2 SDK build (2026-06-10)

7. **Sui keystore key index.** The Sui keystore at `~/.sui/sui_config/sui.keystore` stores keys as a JSON array of base64-encoded strings (flag byte + 32 secret bytes). The active address `0x4dbdd19fbc0fb81382f57a684e2554626a42cb099dd1a531666d90b4e9fc2d15` is at index 1 (not 0) in the default keystore. The `SUI_KEY_INDEX` env var (default 1 in `load-env.ts`) controls which key is loaded. If a fresh environment has the key at a different index, set `SUI_KEY_INDEX=N` in `.env`.

8. **e2e-roundtrip-appender.js exits with SIGPIPE (code 13) instead of waiting for SIGKILL.** The appender subprocess writes to stdout inherited from the parent. When the parent reads the meta file and proceeds to the verifier without explicitly closing the pipe, the child's `console.log` calls eventually get a SIGPIPE once the parent exits. The child exits with signal SIGPIPE (code 13) instead of being SIGKILL'd. This is functionally equivalent for the demo: the checkpoint was already completed and the meta file written before SIGPIPE occurs. The verifier still runs in a fresh process with no shared state. No fix needed; the behavior satisfies the "kill-and-resume" invariant. The `e2e-roundtrip.js` orchestrator handles this case gracefully.

9. **Sui anchor object read after checkpoint shows stale state for ~0-5s.** After `signAndExecuteTransaction` returns for a checkpoint call, reading the anchor object immediately may return the pre-checkpoint state. The SDK waits 5s then retries up to 10x (2s apart) until `latestBlobId` matches the newly published blob. In practice (tested on testnet 2026-06-10), the first read after 5s already shows the updated state. Documented as Sui testnet indexer lag (issue #1), no additional mitigation needed beyond the existing retry.

10. **`suix_queryEvents` 4th parameter is `descending_order` (boolean), not an order string.** Passing the string `"ascending"` returns `{"code":-32602,"message":"Invalid params","data":"invalid type: string \"ascending\", expected a boolean"}`. The correct call uses `false` for ascending order (oldest-first) and `true` for descending. This differs from some Sui SDK versions that accepted a string. The `order` field in the `@mysten/sui` TypeScript client is typed correctly; this issue affects raw JSON-RPC calls only. Discovered 2026-06-11 while wiring the web replay page event query.
