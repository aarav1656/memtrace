# Seal-gated traces — status

## Proven on testnet (the novel mechanism)
- Per-entry body encryption via Seal threshold IBE; hash computed over CIPHERTEXT.
- **Verify-over-ciphertext PASS** (two independent runs): a public viewer fetches the encrypted blob and recomputes the blake2b-256 root == the on-chain anchored root, with NO decryption key. Integrity + continuity proven without revealing content. seq/ts/kind/prev stay public.
  - Run 1 blob `0pp22ad0J5BG-bKKgzlmCsCM9wtS5aSW2cI4QnT4YfI`, root 1ea3bf8e...
  - Run 2 blob `7ZauAYOyYJCwFILTQOUDTZ91AbC7ghzE6LjqDpGNO7I`, root 40643c2a...
- **Owner decrypt PASS** (fixed 2026-06-17): end-to-end encrypt -> Walrus publish -> verify-over-ciphertext PASS -> owner decrypt SUCCESS, recovering all 3 plaintext entries.
  - Run 3 blob `41BYL609BRGOuxnh9_beQqV_oyRQ4JPbENMIh-trKjU`, root 73308688...
  - Decrypted JSONL matches original plaintext exactly.
- **Non-owner decrypt correctly denied**: address not in allowlist gets "User does not have access to one or more of the requested keys".
- Seal package `0xbfa29822eb736cae689f6fef6d22cf5f86c4503b0f2fe8653f0754c5ac439461::seal_policy`
- Key servers: mysten-testnet-1 (`0x73d05d62...`), mysten-testnet-2 (`0xf5d14a81...`)
- TracePolicy shared object: `0xb0c84567089fbc58137ad93261b4549f0ae4da5ab2a9c61bbd643b3d8e828c4d`
- TracePolicyCap: `0x670888b40ad154b8609f8d341676d6f97ee6b8f9b5da61657c2e3a2fe11f18f8`
- 61/61 SDK unit tests pass; tsc clean.

## Root cause of previous failure (fixed)
`SEAL_POLICY_OBJECT_ID` in `.env` was set to the `TracePolicyCap` object ID (`0x670888b4...`) instead of the `TracePolicy` shared object ID (`0xb0c84567...`). This caused the key-id prefix check in `check_policy` to fail: the key was encrypted with prefix `670888b4...` (Cap bytes), but `seal_approve` validated against `object::id(&policy).to_bytes()` = `b0c84567...` (actual TracePolicy bytes). Fix: corrected `SEAL_POLICY_OBJECT_ID` to point to the TracePolicy shared object.
