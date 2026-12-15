# nonce-migration

Working examples for moving off durable nonce transactions, in Rust and TypeScript. Each example signs an action with a cold key that never goes online, relays it later from a hot key, and reads back the result.

The replacement is a program, not a runtime change. Two candidates exist:

- Anza's [programmatic signer](https://www.solana-program.com/docs/programmatic-signer). It is deployed on devnet. Its examples are in [`anza/`](anza).
- Blueshift's [Vector](https://github.com/blueshift-gg/vector). It is not deployed on any cluster. Its examples are in [`vector/`](vector).

The two directories share no code. They use the same example names, so you can read them side by side. Every example runs against a local `solana-test-validator`, and CI runs all of them.

## Why durable nonces are going away

A durable nonce transaction is the one transaction lifetime the runtime handles as a special case. Its first instruction is `AdvanceNonceAccount`, and its blockhash field holds the nonce value. The runtime checks both before it checks anything else. Cold-storage flows depend on this. It is slated for deprecation once a replacement is in place ([Nonce Replacement Meta-Proposal](https://github.com/solana-foundation/solana-improvement-documents/discussions/456)).

The replacement moves the job into a program. The cold key authorizes an action. A program checks the authorization and a nonce that the program owns, then runs the action on the cold key's behalf.

## What changes

Today a cold key owns the funds and signs a durable nonce transaction that anyone can send later. Under the replacement:

1. The funds move to a PDA derived from the cold key. A program controls the PDA.
2. The cold key signs a message that says "PDA, do this". On Anza it is a v1 transaction message, so a wallet can decode it and show the action. On Vector it is a digest. Neither is sent as a transaction on its own. Neither has a blockhash, an expiry, or a fee.
3. Anyone online puts that message in an ordinary transaction with a fresh blockhash and pays for it.
4. The program checks the signature and consumes a hash-chained nonce, so the message cannot be used twice. Then it runs the action with the PDA as signer.

| | durable nonce | programmatic signer (Anza) | Vector (Blueshift) |
|---|---|---|---|
| Where the funds live | at the cold key | at a PDA derived from the cold key | at a System-owned PDA derived from the cold key |
| What the cold key signs | a whole transaction: fee payer, `AdvanceNonceAccount`, the action | a v1 transaction message, the execution message: a nonce marker, then the action; it is not sent on its own, a relayer submits it inside another transaction | 39 bytes: `vector:` and a digest of the relay transaction's instructions; never a transaction |
| Who pays the fee | the cold key, or a co-signer on the transaction | a hot relayer, at relay time | a hot relayer, at relay time |
| Lifetime | the nonce value in the blockhash field | none on the signed message; the relayer's blockhash on the outer transaction | none unless the cold key signs an expiry slot; the relayer's blockhash on the transaction |
| Nonce account | System program, 80 bytes, the cold key is the authority | the programmatic signer program, 72 bytes, the PDA is the authority | none to start: the vector account, 108 bytes, holds one nonce and the cold key's public key |
| Next nonce value | a future blockhash; not known at signing time | a hash of the current value and the message; known at signing time | the digest the cold key signed; known at signing time |
| Failed action | the nonce advances and the fee is charged | everything rolls back and the signed message stays valid | everything rolls back and the signature stays valid |
| Replay | rejected by the runtime's nonce check | rejected by the programmatic signer program, `NonceMismatch` | rejected by the Vector program, `MissingRequiredSignature` |
| One SOL transfer, on the wire | 303 bytes as a v1 transaction, 289 as a legacy one | about 475-byte relay transaction, holding a 259-byte execution message | 445-byte relay transaction holding two instructions |
| One SOL transfer, compute units | about 300 | about 10,000 | about 17,000 |

A pipeline that finds durable nonce transactions by their first instruction does not find these.

- On Anza the action runs inside an `Execute` instruction to the programmatic signer program, one CPI level down.
- On Vector the action runs inside a `Passthrough` instruction, one CPI level down. An `Advance` instruction sits next to it in the same transaction.

## Which backend

The examples do not recommend a backend. The grid lists the facts that differ today. Each row is independent.

![Which backend do I pick?](decision-backend.svg)

## What you do

Moving a cold-key workflow onto the replacement takes five operations. Each backend's README names the function for each one.

1. **Derive the PDA from the cold key.** There is nothing to create or initialize. It is a plain System address.
2. **Move the funds to it.** Send SOL with an ordinary transfer. Send each token balance to the PDA's associated token account.
3. **Create nonce accounts with the PDA as authority.** Create one per action you want in flight. Anyone can pay.
4. **Sign on the cold side.** Read the nonce value. Build a message that consumes it and then runs the action as the PDA would send it. Sign it. Hand the signed message across the air gap. The next nonce value is already known, so you can sign several actions in sequence.
5. **Relay on the hot side.** Any funded key puts the signed message in a transaction with a fresh blockhash and sends it.

Vector differs in steps 1, 3, and 4:

- **Step 1.** The cold key has two addresses. The vector account holds the nonce and has to be created. A System-owned PDA derived from it holds the funds.
- **Step 3.** Creating the vector account replaces creating a nonce account. One is enough until several actions have to be in flight at once.
- **Step 4.** There is no message. The cold key signs a digest of the instructions the relayer will send.

Afterwards, close the old System nonce accounts to reclaim their rent. Use the System program's `WithdrawNonceAccount` instruction or `solana withdraw-from-nonce-account`.

## Before you move funds

- **A failed action can be relayed again.** If the action fails, the whole relay rolls back, including the nonce. The same signed action can land later, and nothing has to be signed again. It stays valid until its nonce moves. A durable nonce transaction uses up its nonce on failure. See `failed-attempt`.
- **Add a deadline to end that earlier.** On Anza, put an instruction that fails after the deadline into the action. The examples use the third-party Lighthouse program for this. On Vector, sign an expiry slot. See `deadline`.
- **The relayer chooses when to relay, the blockhash, the fee payer, and the compute budget.** It cannot change the action, the amount, the recipient, or the nonce. Any such change invalidates the signature. On Vector the relayer also cannot add an instruction to the transaction.
- **The programs are not released yet.** The Anza program is on devnet only, under one upgrade key, and not yet fully audited. The JavaScript client is published at 2.0.0 and the Rust crates at 1.0.0. These examples build the program from the commit the Rust interface crate was released at. Do not pre-sign against devnet addresses and expect them to hold. Vector has no release and no deployment. Its examples pin one commit for the program and both SDKs.

## Quick start

```sh
cd anza               # or vector
just setup-solana     # Anza CLI 4.4.1
just setup            # Rust and TypeScript dependencies
just setup-programs   # build the backend's programs from its pinned commit
just demo             # start a validator, run every example, shut it down
```

To keep a validator up and run the examples yourself:

```sh
just validator-start  # local validator with the backend's programs loaded
just sign-relay       # …then any example below
just validator-stop
```

Both backends start their validator on the same ports. Run one at a time. The `Justfile` in this directory runs `check`, `test`, and `demo` on every backend.

## Examples

Every example exists on both backends, in Rust and TypeScript. Run the recipes from inside [`anza/`](anza) or [`vector/`](vector). The recipe names are the same in both. `just <example>` runs the Rust version and `just ts-<example>` runs the TypeScript version.

![Which example do I read?](decision-example.svg)

| Example | What it shows | Anza | Vector |
|---|---|---|---|
| `sign-relay` | Sign a SOL transfer with a cold key. Relay it after the signing-time blockhash expires. An edited relay and a replay are rejected. | [Rust](anza/rust/src/bin/sign-relay.rs), [TypeScript](anza/ts/kit/src/sign-relay.ts) | [Rust](vector/rust/src/bin/sign-relay.rs), [TypeScript](vector/ts/web3js-v3/src/sign-relay.ts) |
| `token-transfer` | Sign a token withdrawal with a cold key. The action also creates the recipient's token account. | [Rust](anza/rust/src/bin/token-transfer.rs), [TypeScript](anza/ts/kit/src/token-transfer.ts) | [Rust](vector/rust/src/bin/token-transfer.rs), [TypeScript](vector/ts/web3js-v3/src/token-transfer.ts) |
| `multi-signer` | Two cold approvers sign one token withdrawal on separate machines. A relay with one signature is rejected. With both it lands. | [Rust](anza/rust/src/bin/multi-signer.rs), [TypeScript](anza/ts/kit/src/multi-signer.ts) | [Rust](vector/rust/src/bin/multi-signer.rs), [TypeScript](vector/ts/web3js-v3/src/multi-signer.ts) |
| `failed-attempt` | A relay that lands and fails keeps its nonce. The same signed action lands later. | [Rust](anza/rust/src/bin/failed-attempt.rs), [TypeScript](anza/ts/kit/src/failed-attempt.ts) | [Rust](vector/rust/src/bin/failed-attempt.rs), [TypeScript](vector/ts/web3js-v3/src/failed-attempt.ts) |
| `deadline` | An action signed with a deadline is rejected once that slot has passed. | [Rust](anza/rust/src/bin/deadline.rs), [TypeScript](anza/ts/kit/src/deadline.ts) | [Rust](vector/rust/src/bin/deadline.rs), [TypeScript](vector/ts/web3js-v3/src/deadline.ts) |
| `cancel` | Cancel a signed action by landing another one over the same nonce. The cancelled action is then rejected. | [Rust](anza/rust/src/bin/cancel.rs), [TypeScript](anza/ts/kit/src/cancel.ts) | [Rust](vector/rust/src/bin/cancel.rs), [TypeScript](vector/ts/web3js-v3/src/cancel.ts) |
| `migrate` | Move a cold key's SOL, tokens, mint and freeze authority, and locked stake to its PDA in one checked transaction. Then use each of them. | [Rust](anza/rust/src/bin/migrate.rs), [TypeScript](anza/ts/kit/src/migrate.ts) | [Rust](vector/rust/src/bin/migrate.rs), [TypeScript](vector/ts/web3js-v3/src/migrate.ts) |
| `parallel` | Sign three actions at once, each over its own nonce account. Relay them out of order. | [Rust](anza/rust/src/bin/parallel.rs), [TypeScript](anza/ts/kit/src/parallel.ts) | [Rust](vector/rust/src/bin/parallel.rs), [TypeScript](vector/ts/web3js-v3/src/parallel.ts) |
| `airgapped` | Sign on a machine with no network. It receives what the online side prepared, shows it, and signs it. | [Rust](anza/rust/src/bin/airgapped.rs), [TypeScript](anza/ts/kit/src/airgapped.ts) | [Rust](vector/rust/src/bin/airgapped.rs), [TypeScript](vector/ts/web3js-v3/src/airgapped.ts) |

Each backend's README describes its examples and what they print.

There are no Python or Go examples. Neither backend has a client in those languages.

## Layout

```
anza/        Anza programmatic signer: Rust and TypeScript examples, tests, scripts, its own README and Justfile
vector/      Blueshift Vector: the same, with the same example and recipe names
Justfile     runs check, test, and demo on every backend
```

Each backend is laid out like `transaction-v1/`:

- `rust/src/bin/` and `ts/<library>/src/` hold one entry point per example.
- `rust/src/` and `ts/<library>/src/lib/` hold the modules the examples share, with matching names.
- `rust/tests/` and `ts/<library>/test/` hold the offline tests.
- `scripts/` holds the validator and program setup.

The TypeScript library is `kit` for Anza and `web3js-v3` for Vector. Each project's own client is written for that library.

## Additional resources

- [Nonce Replacement Meta-Proposal, SIMD discussion #456](https://github.com/solana-foundation/solana-improvement-documents/discussions/456)
- [Programmatic Signer docs](https://www.solana-program.com/docs/programmatic-signer)
- [solana-program/programmatic-signer](https://github.com/solana-program/programmatic-signer)
- [blueshift-gg/vector](https://github.com/blueshift-gg/vector)
