# Known RPC / external-service quirks

Read this before wiring any Walrus, Sui, or MemWal call. Add an entry the moment you discover a quirk; future agents read this first.

## Inherited from the Leash build (same testnet, proven)

1. **Sui testnet indexer lag.** Event queries and object reads can trail tx finality by seconds. All reads that follow a write go through a retry helper tolerant of "not found" for ~10s.
2. **DeepBook SDK `simulateTransaction` BCS bug** (only relevant to the Leash adapter if it ever builds PTBs): use the `devInspectTransactionBlock` workaround pattern from the Leash relay. The MemTrace adapter should not need PTB simulation at all.

## To verify during Day 1 spikes (then update)

3. **Walrus publisher blob ID encoding.** Confirm the exact `blobId` string form returned by `PUT /v1/blobs` and that the same string works in `GET $AGGREGATOR/v1/blobs/<id>`. Record the round-trip evidence here.
4. **Walrus testnet publisher rate limits / max blob size.** Unknown. Spike with a 1MB JSONL segment.
5. **MemWal network support.** SDK `suiNetwork` defaults to `mainnet`; testnet support unconfirmed. Record the spike outcome and the chosen account topology here.
6. **MemWal relayer is beta.** Pin the `@mysten-incubation/memwal` version in package.json (exact, no caret). Record the pinned version and the relayer `health()` output here.
