# vector

Working examples for [Vector](https://github.com/blueshift-gg/vector), Blueshift's replacement for durable nonce transactions, in Rust and TypeScript. Each example signs an action with a cold key that never goes online, relays it later from a hot key, and reads back the result.

Every example runs against a local `solana-test-validator` from Anza CLI 4.4.1, with the Vector program loaded. CI runs all of them. The [directory README](../README.md) explains what changes from a durable nonce transaction and the operations of a migration. This README covers what is specific to Vector.

## Terms

- **Durable nonce**: a System program nonce account and the transaction that consumes it. This is what you have today.
- **Vector account**: an account of the Vector program at an address derived from the cold key. It stores that key and one nonce.
- **System PDA**: a second address, derived from the vector account and owned by the System program. It holds the SOL.
- **Advance**: the instruction that carries the cold key's signature and moves the nonce.
- **Passthrough**: the instruction that runs the action as the vector account or its system PDA.
- **Digest**: the hash of the transaction's instructions, the nonce, and the vector account's address. The cold key signs it, and it becomes the next nonce.

The names are Vector's, as its README and SDKs use them.

## Quick start

```sh
just setup-solana     # Anza CLI 4.4.1
just setup            # Rust and TypeScript dependencies
just setup-programs   # build the Vector program from the pinned commit
just demo             # start a validator, run every example, shut it down
```

To keep a validator up and run the examples yourself:

```sh
just validator-start  # local validator with the Vector program loaded
just sign-relay       # …then any example below
just validator-stop
```

Vector has no release. It has no tags, nothing on crates.io or npm, and the program is not deployed on any cluster. Everything here is pinned to one commit of [blueshift-gg/vector](https://github.com/blueshift-gg/vector). The `Justfile` names that commit once.

- The Rust SDK is a git dependency on that commit.
- `just setup-programs` builds the program from it with `cargo build-sbf`.
- The part of the TypeScript SDK the examples use is checked in under [`ts/web3js-v3/src/client/`](ts/web3js-v3/src/client). `just vendor-ts-client` copies it from that commit.

## Examples

| What | Rust | TypeScript |
|---|---|---|
| Sign a SOL transfer with a cold key. Relay it after the signing-time blockhash expires. An edited relay and a replay are rejected. | `just sign-relay` | `just ts-sign-relay` |
| Sign a token withdrawal with a cold key. The action also creates the recipient's token account. | `just token-transfer` | `just ts-token-transfer` |
| Two cold approvers sign one token withdrawal on separate machines. A relay with one signature is rejected. With both it lands. | `just multi-signer` | `just ts-multi-signer` |
| A relay that lands and fails keeps its nonce. The same signed action lands later. | `just failed-attempt` | `just ts-failed-attempt` |
| An action signed with a deadline is rejected once that slot has passed. | `just deadline` | `just ts-deadline` |
| Cancel a signed action by landing another one over the same nonce. The cancelled action is then rejected. | `just cancel` | `just ts-cancel` |
| Move a cold key's SOL, tokens, mint and freeze authority, and locked stake to its system PDA in one checked transaction. Then use each of them. | `just migrate` | `just ts-migrate` |
| Sign three actions at once, each over its own nonce account. Relay them out of order. | `just parallel` | `just ts-parallel` |
| Sign on a machine with no network. It receives what the online side prepared, shows it, and signs it. | `just airgapped` | `just ts-airgapped` |

Source: [`rust/src/bin/`](rust/src/bin) and [`ts/web3js-v3/src/`](ts/web3js-v3/src).

The operations below are calls into the Vector SDK. The shared modules in [`rust/src/`](rust/src) and [`ts/web3js-v3/src/lib/`](ts/web3js-v3/src/lib) hold only what the SDK lacks.

| Operation | Rust | TypeScript |
|---|---|---|
| Derive the two addresses | `find_vector_pda`, `find_system_pda` | `findVectorPda`, `findSystemPda` |
| Create the vector account | `create_initialize_ed25519` | `createInitializeEd25519` |
| Move the funds | an ordinary transfer to the system PDA | an ordinary transfer to the system PDA |
| Read the nonce | `vector::fetch_nonce` | `fetchVectorAccount` |
| Wrap the action | `create_system_passthrough_instruction` | `createSystemPassthroughInstruction` |
| Sign on the cold side | `sign_advance_instruction_ed25519` | `signAdvanceInstructionEd25519` |
| Compute the next nonce | `advance_vector_digest` | `advanceVectorDigest` |
| Relay on the hot side | send the two instructions | send the two instructions |
| Sign with several approvers | `advance_message` once, `signer_digest` per approver, each signs `signed(&digest)`, then `create_multi_advance_instruction` and `create_multi_passthrough_instruction` | `advanceMessage` once, `signerDigest` and `signDigestEd25519` per approver, then `createMultiAdvanceInstruction` and `createMultiPassthroughInstruction` |
| Sign with a deadline | `advance_message` with the last valid slot, `signer_digest`, `create_multi_advance_instruction` | `signAdvanceInstructionEd25519` with a trailing `validUntil` |
| Cancel a signed action | `sign_revocation_instruction_ed25519`; `revocation_digest` is the nonce it leaves | `signRevocationInstructionEd25519`; `revocationDigest` is the nonce it leaves |
| Migrate with both owners signing | a durable nonce transaction carrying `Advance` and `Passthrough`; sign the `Advance` with `AdvanceNonceAccount` as a pre-instruction and the cold key as fee payer | the same, with `signAdvanceInstructionEd25519` |
| Keep several actions in flight | one nonce account per action: `create_initialize_nonce_instruction`, then sign with `AdvanceSigner { nonce_account }` over `signed_nonce` | one nonce account per action: `createInitializeNonceInstruction`, then sign with `{ nonceAccount }` over `signedNonce` |
| Sign only a digest offline | `advance_vector_digest` online, sign `signed(&digest)` offline, then `create_advance_instruction` online | `advanceVectorDigest` online, `signDigestEd25519` offline, then `createAdvanceInstruction` online |
| Build the token instructions | `spl-token-interface`, `spl-associated-token-account-interface` | `@solana-program/token`, converted by `toTransactionInstructions` in `token.ts` |

### `sign-relay`

Sends the same transfer twice: first as a durable nonce transaction, then through Vector. It prints what it builds at each step.

1. The cold key signs.
2. The example waits for a blockhash captured at signing time to expire (150 slots). This shows that what the cold key signed outlives a blockhash. Set `VECTOR_SKIP_EXPIRY=true` to skip the wait.
3. It relays the same signature with the amount doubled. The relay is rejected.
4. It relays the real action. It lands.
5. It relays the same action again. The relay is rejected.

### `token-transfer`

A withdrawal of tokens instead of SOL. The system PDA holds 1,000 of a Token program mint, the kind USDC is. The cold key signs one action. The action creates the recipient's token account, with the system PDA paying the rent, and moves 250 tokens into it. The hot key relays it.

- **Compute units.** It costs 32,000 to 36,000 compute units. A SOL transfer costs about 17,000. Most of the difference is the account creation. The figure changes from run to run, because deriving the token account addresses costs more for some keys than for others.
- **Where the numbers come from.** Both are measured on a local validator with the program built from the pinned commit. Vector is not deployed on any cluster, so there is no mainnet figure.
- **Size.** The `Passthrough` data grows from 19 bytes to 21. It holds each instruction's data and account count. The accounts themselves are listed on the instruction.

### `multi-signer`

Two approvers on one withdrawal. Each cold key has its own vector account and system PDA. The 1,000 tokens belong to a Token program multisig whose two signers are those system PDAs, so neither approver can move them alone.

1. The instructions are built once, with both approvers listed.
2. Each approver signs its own digest on its own machine. Here the second approver signs first.
3. The hot key puts both signatures into one `Advance`.
4. A relay with one signature is rejected.
5. A relay with both lands. Each account's nonce moves to the digest its approver signed.

It costs about 32,000 compute units.

### `failed-attempt`

Shows what a failed relay leaves behind.

1. The cold key signs a transfer the system PDA cannot afford.
2. The relay is sent without simulation, so it lands on chain and fails. The relayer pays the fee. The nonce is rolled back with everything else.
3. The system PDA is funded.
4. The same two instructions are relayed again and land. Nothing is signed again.

A durable nonce transaction that landed and failed would have used up its nonce.

### `deadline`

Signs a transfer that is valid for 20 slots. The example waits past the deadline and relays. The relay is rejected with Vector's `Expired`. No funds move and the nonce is unchanged.

### `cancel`

Cancels an action that has already been signed.

1. The cold key signs a transfer.
2. In the same session it signs a revocation over the same nonce. A revocation is an `Advance` with no other instruction.
3. The hot key relays the revocation. It only advances the nonce.
4. The transfer is relayed. Its signature no longer verifies, so it is rejected. The recipient's balance stays at zero.

### `migrate`

Moves everything a cold key controls to its system PDA. The cold key starts out with:

- SOL and tokens.
- The mint and freeze authority of a mint.
- The staker, withdrawer, and lockup custodian roles of a stake account.

One transaction hands all of it to the key's system PDA. Then the cold key signs one digest, and the PDA spends SOL, sends tokens, mints, freezes a token account, and withdraws from the locked stake. The migration costs 71,000 to 73,000 compute units. The follow-up costs about 46,000.

The migration is "checked":

- It is a durable nonce transaction signed by the cold key. This is the last one the cold key needs.
- Inside it is an `Advance` signed by the same key that lets the system PDA sign.
- Both signatures are required. The stake program's `AuthorizeChecked` and `SetLockupChecked` require the new authority to sign. If the PDA cannot act, the migration fails and nothing moves.

The example shows the failure first. The cold key sends the same handover on its own, without the system PDA signing. It is rejected with a missing signature.

### `parallel`

Signs three transfers in one session and relays them in a different order. A vector account holds one nonce value, so actions signed over it land one after the other. Here each transfer is signed over its own nonce account. A nonce account is a separate small account that holds a nonce of its own. Each transfer lands on its own. The vector account's own nonce does not move.

### `airgapped`

Splits the flow into three steps: prepare online, review and sign offline, relay online.

1. The online side reads the nonce, builds the `Passthrough` instruction that holds the transfer, and computes the 32-byte digest.
2. The offline step is a function that is not given a connection, so it cannot make a network call. It receives only the digest. The key signs 39 bytes: the text `vector:` followed by the digest. The step prints those bytes, as a hardware wallet does, and hands back the 64-byte signature.
3. The online side puts the signature into an `Advance` instruction and relays it with the `Passthrough`.

A digest is a hash, so the transfer cannot be read from it. The operator relies on the online side to have computed the digest from the intended action.

## The two instructions

```text
relay transaction            signed by the hot relayer, fresh blockhash, pays the fee, 445 bytes, v1
├─ Advance instruction       to the Vector program: the cold key's signature and an expiry slot, 73 bytes of data
└─ Passthrough instruction   to the Vector program: the action, to run as the system PDA, 19 bytes of data
   └─ the action             an ordinary System transfer from the system PDA
```

There is no inner message.

- **The cold key signs a digest of the transaction's instructions.** The program reads the instructions back from the instructions sysvar: every top-level instruction, in order, with only the signature itself cut out.
- **`Advance` checks the signature against that digest.** It stores the digest as the account's next nonce.
- **`Passthrough` checks that an `Advance` naming the same account came earlier in the transaction.** Then it runs the action by CPI with the system PDA as signer.

What the cold key signs is 39 bytes: the text `vector:` followed by the digest.

## What crosses the air gap

The cold side needs one thing from the network: the nonce value. It hands the relayer the two instructions, `Advance` and `Passthrough`, as `sign_advance_instruction_ed25519` and `create_system_passthrough_instruction` return them.

The cold side can also receive only the digest. `airgapped` does this. The online side builds the `Passthrough` and computes the digest. The cold side signs `vector:` and the digest, and returns only the 64-byte signature. The online side builds the `Advance` from it with `create_advance_instruction`. In this form the cold side cannot check the action.

The SDK defines no file format for the handoff. Serialize the bytes in whatever way your air gap requires.

The relayer cannot change the amount, the recipient, or the nonce. It cannot add, drop, or reorder an instruction. Any such change invalidates the signature. It chooses when to relay, the blockhash, the fee payer, and the compute budget.

The next nonce is known before anything is sent. It is the digest the cold key signed: `sha256(sha256(instructions) || current nonce || vector account)`. Because of this, you can sign a chain of actions up front, each valid only after the one before. The examples check this value after relaying.

## Common gotchas

**There are two addresses. Send the SOL to the second.** The vector account belongs to the Vector program, so it cannot be the source of a System transfer. The system PDA can, and `create_system_passthrough_instruction` signs as it. SOL sent to the vector account by mistake is not lost. It leaves only through the program's `Withdraw` or `Close` instruction.

**Create the vector account before the cold key signs.** The nonce lives in it. Its first value is derived from a slot hash at creation, so it cannot be computed ahead. Anyone can create the account for any key and pay its rent. The cold key does not sign. So the account existing says nothing about who created it.

**The signature does not expire unless you sign an expiry.** `sign_advance_instruction_ed25519` signs an expiry slot of never, which matches a durable nonce transaction. A relay that fails rolls back the nonce with everything else, so it can be sent again later. `Advance` takes a last valid slot to limit this. In TypeScript it is the trailing `validUntil` argument of the same function. In Rust, build the digest with `advance_message` and `signer_digest`, and the instruction with `create_multi_advance_instruction`. `deadline` does both. The deadline is a slot, not a time.

**Every rejection is `MissingRequiredSignature`.** A replay, an edited amount, and an instruction the relayer added all fail the same way. The digest the program rebuilds is not the one that was signed. There is no custom error code to tell them apart.

**The relayer cannot add a Compute Budget instruction.** The digest covers every top-level instruction. On a v1 transaction this does not matter. The limits and the priority fee are fields of the message, and the digest does not cover them. On a legacy transaction they are instructions, so the cold key has to sign them in.

**Unset v1 limits are zero.** State the compute unit limit and the loaded-accounts limit. The SDK's `createV1Transaction` defaults to the maximum of each. The examples request 200,000 compute units and 4 MB. A SOL transfer uses about 17,000 compute units. A token transfer that creates the recipient's account uses 32,000 to 36,000. Both load the 580 KB program.

**The cold key signs a hash.** A hardware wallet shows `vector:` and 32 bytes, not the transfer. `airgapped` shows the same. `verify_advance_signature` in the Rust SDK checks a signature against a set of instructions offline, with the program's own code, and returns the next nonce. The TypeScript SDK has `verifyAdvanceTransaction`, which is not among the vendored files.

**Name the fee payer only if the action does.** The digest covers the fee payer when it is also an account of a signed instruction, a refund to the relayer for example. In that case, pass it as the last argument of the signing functions. Then only that key can relay. In these examples it is not, so any funded key can relay.

**Each approver has its own account and its own nonce.** Two approvers are two vector accounts and two system PDAs. Each signs a different digest: the shared message combined with its own nonce and address. Each account's nonce advances separately. An action needs both only if something it touches requires both to sign, such as the Token multisig in `multi-signer`.

**Fix the signer list before anyone signs.** Every approver's digest covers the full list of signers in the `Advance` instruction and their order. An approver cannot be added, dropped, or swapped after the first signature. The signatures go into the instruction in that same order. A transaction can carry only one `Advance`, so all approvers go into it.

**One-call signing is for one signer.** `sign_advance_instruction_ed25519` builds, signs, and returns an `Advance` for a single key. For several approvers on separate machines, use `advance_message`, `signer_digest`, and `create_multi_advance_instruction`, as `multi-signer` does.

**A revocation has to be signed by the cold key too, and sent alone.** Nothing online can advance the nonce on its own. To cancel, relay the `Advance` from `sign_revocation_instruction_ed25519`. It needs the cold key's signature. Sign it in the same session as the action, and the cold key does not have to come back online to cancel. It was signed as the only instruction of its transaction, so relay it that way.

**Move everything to the system PDA, authorities included.** Both the vector account and its system PDA can sign through `Passthrough`, so either could be a stake or mint authority. `migrate` uses the system PDA for all of it. The system PDA already has to hold the SOL, because the vector account cannot be the source of a System transfer. One address for funds and authorities is simpler to operate and to audit.

**A `Passthrough` can carry another signer.** In the migration the instructions need two signers: the system PDA, which the program signs for, and the cold key as the current owner. The cold key signs the transaction, and `Passthrough` passes that on to the instructions inside. The cold key is the fee payer and also an account of those instructions, so give it as the fee payer when signing the `Advance`. Give `AdvanceNonceAccount` as the instruction that comes before it, because the digest covers every instruction in the transaction.

**A lockup custodian is one more authority to move.** While a stake lockup is in force, changing the withdrawer or withdrawing also needs the custodian's signature. `migrate` moves the withdrawer while the cold key is still custodian, then moves the custodian.

**One nonce, one action in flight.** A vector account holds one nonce, so a second action signed over it is valid only after the first lands. For actions that land independently, create nonce accounts and sign each action over a different one, as `parallel` does. A nonce account cannot be used in the slot it was created in. The nonce that goes into the digest is `signed_nonce`: a hash of the nonce account's nonce and the vector account's own nonce.

**The system PDA pays rent, so keep SOL in it.** It is a System-owned address with lamports. A `Passthrough` can carry `CreateAssociatedTokenAccountIdempotent` with the system PDA as payer. `token-transfer` creates the recipient's account this way. A system PDA that holds only tokens cannot do that. The token accounts belong to the system PDA, not to the vector account.

**No token client is written for `@solana/web3.js` 3.** `@solana/spl-token` still requires web3.js 1. So the TypeScript examples build their token instructions with `@solana-program/token`, the `@solana/kit` client. web3.js 3 is built on kit and its own compiler accepts kit instructions. The Vector SDK's builders take only `TransactionInstruction`, and web3.js does not export its converter. [`ts/web3js-v3/src/lib/token.ts`](ts/web3js-v3/src/lib/token.ts) has a hand-written one, `toTransactionInstructions`, until one of the two changes.

**The TypeScript SDK is not on npm and targets `@solana/web3.js` 3, not `@solana/kit`.** [`scripts/vendor-ts-client.sh`](scripts/vendor-ts-client.sh) copies the six source files the Ed25519 scheme needs out of the pinned commit. The SDK's index and its offline verifier import every signature scheme, and with them the post-quantum libraries. The examples need neither. On crates.io, `vector-core` is an unrelated project, so the Rust SDK is a git dependency.

**The program builds for SBPF v0.** `cargo build-sbf` 4.4 targets SBPF v3 by default. Under v3 the program's dependencies fail to link their syscalls. `scripts/setup-programs.sh` passes `--arch v0`, as the Vector README says to.

## Version requirements

| Component | Minimum | Why |
|---|---|---|
| Anza CLI / Agave | 4.4.1 | the current stable release; every transaction here is v1, for which Vector asks 4.2.2 or later |
| `blueshift-gg/vector` | commit `f806f6c` (14 Nov 2026), version 2.0.0 | the program, the Rust SDK, and the vendored TypeScript SDK come from this commit; there are no tags or releases |
| `vector-core` | git, same commit | the Rust SDK; it depends on the program crate, so the digest is computed by the program's own code |
| Rust | 1.100.0 | the toolchain `nonce-migration/anza` pins, so both backends build with one |
| `ed25519-dalek` | 2.1.1 | the key type the SDK's Ed25519 signer takes, at the exact version it pins |
| `solana-message` | 5.1.0 | the version `nonce-migration/anza` uses; `v1::Message` for every transaction |
| `@solana/web3.js` | 3.2.1 | the SDK's peer dependency; `compileToV1Message` and v1 `VersionedTransaction` |
| `@noble/curves`, `@noble/hashes` | 1.8.0, 1.7.0 | what the vendored SDK files import for Ed25519 and SHA-256 |
| `spl-token-interface` | 3.0.0 | the version `nonce-migration/anza` uses; `spl-associated-token-account-interface` 2.0.0 alongside it |
| `@solana-program/token` | 0.18.0 | the `createMint`, `mintToATA`, and `transferToATA` instruction plans |
| `solana-stake-interface`, `@solana-program/stake` | 5.1.1, 0.11.0 | `migrate`: the crate builds the stake instructions in Rust; in TypeScript web3.js's own `StakeProgram` builds them and the kit client reads the account back |
| `@solana/kit` | 8.6.0 | what `@solana-program/token` is written for and web3.js 3 is built on; `createNoopSigner` and `flattenInstructionPlan` |

## Configuration

Every example reads its settings from the environment.

| Variable | Default | Used by |
|---|---|---|
| `VECTOR_RPC_URL` | `http://127.0.0.1:8899` | all examples |
| `VECTOR_RPC_SUBSCRIPTIONS_URL` | `ws://127.0.0.1:8900` | TypeScript examples |
| `VECTOR_SKIP_EXPIRY` | unset | set to any value to relay without waiting for the signing-time blockhash to expire |
| `VECTOR_COMMIT` | set by `just` | the pinned commit the scripts clone |

## Testing

```sh
just test   # offline: what the cold key signs and the next nonce, in both languages
just demo   # every example against a fresh validator; each checks its own result
just check  # format, lint, typecheck, and the offline tests
```

CI runs `just check` and `just demo`.

**Offline tests.** They sign one fixed transfer in both languages and assert the same `Advance` data and the same next nonce. [`rust/tests/wire.rs`](rust/tests/wire.rs) and [`ts/web3js-v3/test/wire.test.ts`](ts/web3js-v3/test/wire.test.ts) hold the same expected values. Unlike a compiled message, the digest does not depend on how a library orders accounts. So the two SDKs agree byte for byte, and an action signed in one language relays from the other.

**Live tests.** The examples are the live tests. Each exits non-zero unless the relay landed, the funds arrived, and the nonce advanced to the value computed at signing time. Some require more:

- `sign-relay`: a relay with the amount edited and a replay are both rejected.
- `multi-signer`: the one-signature relay is rejected, and both nonces advance.
- `failed-attempt`: the first relay fails on chain with the nonce unchanged.
- `deadline`: the late relay is rejected with the nonce unchanged.
- `cancel`: the cancelled action is rejected with the funds unmoved.
- `migrate`: the handover without the new owner is rejected. Every balance, every authority, and the lockup are checked after each of its two transactions.
- `parallel`: all three transfers land out of order, with each nonce account advanced.
- `airgapped`: the transfer signed offline lands.

## Layout

```
rust/src/bin/               Rust example binaries, one per example
rust/src/                   the Rust library they share
rust/tests/                 offline tests
ts/web3js-v3/src/           @solana/web3.js 3 example scripts, one per example
ts/web3js-v3/src/lib/       the modules they share
ts/web3js-v3/src/client/    the Ed25519 part of the Vector TypeScript SDK, vendored from the pinned commit
ts/web3js-v3/test/          offline tests
scripts/                    validator, program build, and SDK vendoring
```

Runnable examples are separate from the code they share. A file directly under `rust/src/bin/` or `ts/web3js-v3/src/` is an entry point. It runs top to bottom and has a `just` recipe.

The library modules have matching names in both languages, and match `nonce-migration/anza`:

- `cluster` connects, funds keys, sends v1 transactions, and checks the program is deployed.
- `durable_nonce` (`durable-nonce` in TypeScript) is the durable nonce flow, for comparison.
- `token` holds the token helpers the examples need. In Rust that includes the mint setup. In TypeScript it includes the conversion of kit instructions.
- `vector`, in Rust only, reads the nonce of a vector account and of a nonce account. The TypeScript SDK does this itself.

## Additional resources

- [blueshift-gg/vector](https://github.com/blueshift-gg/vector), whose README is the specification
- [Nonce Replacement Meta-Proposal, SIMD discussion #456](https://github.com/solana-foundation/solana-improvement-documents/discussions/456)
