# Seal-gated traces — status

## Proven on testnet (the novel mechanism)
- Per-entry body encryption via Seal threshold IBE; hash computed over CIPHERTEXT.
- **Verify-over-ciphertext PASS** (two independent runs): a public viewer fetches the encrypted blob and recomputes the blake2b-256 root == the on-chain anchored root, with NO decryption key. Integrity + continuity proven without revealing content. seq/ts/kind/prev stay public.
  - Run 1 blob `0pp22ad0J5BG-bKKgzlmCsCM9wtS5aSW2cI4QnT4YfI`, root 1ea3bf8e...
  - Run 2 blob `7ZauAYOyYJCwFILTQOUDTZ91AbC7ghzE6LjqDpGNO7I`, root 40643c2a...
- Seal package `0xbfa29822eb736cae689f6fef6d22cf5f86c4503b0f2fe8653f0754c5ac439461::seal_policy`, key servers mysten-testnet-1/2, policy `0x670888b4...`.
- 19/19 SDK unit tests pass; tsc clean.

## Open item (honest)
- Owner decrypt via the Seal key servers returns "User does not have access to one or more of the requested keys". This is the `seal_approve` access path / session-key construction, not the encryption or the verify mechanism. Under active debug; the headline claim (public verify on encrypted memory) does not depend on it.
