# anza

Working examples for the [programmatic signer](https://www.solana-program.com/docs/programmatic-signer), Anza's replacement for durable nonce transactions, in Rust and TypeScript. Each example signs an action with a cold key that never goes online, relays it later from a hot key, and reads back the result.

Every example runs against a local `solana-test-validator` from Anza CLI 4.4.1, with the Ed25519 Programmatic Signer program and Lighthouse loaded. CI runs all of them. The [directory README](../README.md) explains what changes from a durable nonce transaction and the five operations of a migration. This README covers what is specific to Anza.

## Terms

- **Durable nonce**: a System program nonce account and the transaction that consumes it. This is what you have today.
- **Programmatic signer program**: the Ed25519 Programmatic Signer, `Ed255nx6SsXdu34c2k3tJV8qcitpg2CHbW1bmPNLpsDm`. One program creates nonce accounts, checks signatures, and runs actions.
- **SPL nonce**: a nonce account owned by the programmatic signer program. It holds the value an action consumes.
- **Execution message**: what the cold key signs. It is a v1 transaction message. Its first instruction is a `ConsumeNonce` marker naming the nonce account, the rest is the action, and its blockhash field holds the nonce. It is not sent on its own. A relayer submits it inside another transaction.
- **Relay signer**: a key that signs the relay transaction and whose signature the program passes on to the action.

The names are Anza's, as its crates and CLI use them, except "SPL nonce", which these examples use to tell the program's nonce accounts from System ones. Below, "run" means an action taking effect. "Execute" is used only for the `Execute` instruction.

## Quick start

```sh
just setup-solana     # Anza CLI 4.4.1
just setup            # Rust and TypeScript dependencies
just setup-programs   # build the programmatic signer program from the pinned commit
just demo             # start a validator, run every example, shut it down
```

To keep a validator up and run the examples yourself:

```sh
just validator-start  # local validator with the program and Lighthouse loaded
just sign-relay       # …then any example below
just validator-stop
```

The examples use the released clients:

- [`@solana-program/ed25519-programmatic-signer`](https://www.npmjs.com/package/@solana-program/ed25519-programmatic-signer) from npm.
- The `spl-programmatic-signer-core` and `spl-ed25519-programmatic-signer-interface` crates from crates.io.

The program has no binary release. `just setup-programs` builds it with `cargo build-sbf` from the commit the Rust interface crate was released at, the [`ed25519-interface@v1.0.0`](https://github.com/solana-program/programmatic-signer/tree/ed25519-interface%40v1.0.0) tag. The `Justfile` names that commit once.

## Examples

| What | Rust | TypeScript |
|---|---|---|
| Sign a SOL transfer with a cold key. Relay it after the signing-time blockhash expires. An edited relay and a replay are rejected. | `just sign-relay` | `just ts-sign-relay` |
| Sign a token withdrawal with a cold key. The action also creates the recipient's token account. | `just token-transfer` | `just ts-token-transfer` |
| Two cold approvers sign one token withdrawal on separate machines. A relay with one signature is rejected. With both it lands. | `just multi-signer` | `just ts-multi-signer` |
| A relay that lands and fails keeps its nonce. The same signed action lands later. | `just failed-attempt` | `just ts-failed-attempt` |
| An action signed with a deadline is rejected once that slot has passed. | `just deadline` | `just ts-deadline` |
| Cancel a signed action by landing a salted, empty one over the same nonce. The cancelled action is then rejected. | `just cancel` | `just ts-cancel` |
| Move a cold key's SOL, tokens, mint and freeze authority, and locked stake to its PDA in one checked transaction. Then use each of them. | `just migrate` | `just ts-migrate` |
| Sign three actions at once, each over its own nonce account. Relay them out of order. | `just parallel` | `just ts-parallel` |
| Sign on a machine with no network. It receives what the online side prepared, shows it, and signs it. | `just airgapped` | `just ts-airgapped` |

Source: [`rust/src/bin/`](rust/src/bin) and [`ts/kit/src/`](ts/kit/src).

The operations below are mostly calls into the official clients. The shared modules in [`rust/src/`](rust/src) and [`ts/kit/src/lib/`](ts/kit/src/lib) hold only what those clients lack.

| Operation | Rust | TypeScript |
|---|---|---|
| Derive the PDA | `ProgrammaticSigner::derive_address` | `findProgrammaticSignerPda` |
| Move the funds | an ordinary transfer | an ordinary transfer |
| Create a nonce account | `spl_nonce::create_nonce_account` | `createNonceAccount` in `spl-nonce.ts` |
| Build the execution message | core's `message::execution_message`, with the cold key as an additional signer | `executionMessage` in `signer.ts` |
| Sign on the cold side | `sign_and_execute`, or `sign_execution_message` for the signatures alone | `signBytes` over the message bytes |
| Compute the next nonce | `spl_nonce::next_nonce` | `nextNonce` in `spl-nonce.ts` |
| Relay on the hot side | send the `Execute` instruction | `client.ed25519ProgrammaticSigner.instructions.execute(executeInput(...))` |
| Sign with several approvers | `execution_message` with every cold key as an additional signer, each calls `sign_execution_message`, then core's `instruction::execute` with all the signatures | `executionMessage` with every cold key in `additionalSigners`, each `signBytes`, then `executeInput` with all the signatures |
| Add a deadline | `lighthouse-sdk`'s `AssertSysvarClockBuilder` as the first instruction of the action | `lighthouse-sdk`'s `getAssertSysvarClockInstruction` as the first instruction of the action |
| Cancel a signed action | core's `message::cancellation_message` with a random salt over the same nonce, signed and relayed like any action | `cancellationMessage` in `signer.ts` with a random salt, signed and relayed like any action |
| Migrate with both owners signing | a durable nonce transaction carrying `Execute`, with the cold key in `relay_signers` | the same, with the cold key passed to `executeInput` as a relay signer |
| Keep several actions in flight | one nonce account per action, each made with `spl_nonce::create_nonce_account` | one nonce account per action, each made with `createNonceAccount` |
| Review a message before signing it offline | `wincode::deserialize` for the message, `Instruction::try_from_bytes` from the interface crate for `ConsumeNonce` | `getCompiledTransactionMessageDecoder` and `decompileTransactionMessage` for the message, `parseConsumeNonceInstruction` for `ConsumeNonce` |

### `sign-relay`

Sends the same transfer twice: first as a durable nonce transaction, then through the programmatic signer. It prints what it builds at each step.

1. The cold key signs the execution message.
2. The example waits for a blockhash captured at signing time to expire (150 slots). This shows the signed message outlives a blockhash. Set `PSIGNER_SKIP_EXPIRY=true` to skip the wait.
3. It relays the signature with the amount edited. The program rejects it with `InvalidSignature`.
4. It relays the real message. It lands.
5. It relays the same message again. The program rejects it with `NonceMismatch`.

### `token-transfer`

A withdrawal of tokens instead of SOL. The PDA holds 1,000 of a Token program mint, the kind USDC is. The cold key signs one action. The action creates the recipient's token account, with the PDA paying the rent, and moves 250 tokens into it. The hot key relays it.

It costs about 26,000 to 35,000 compute units. A SOL transfer costs about 10,000. Most of the difference is the account creation. This example does not wait for a blockhash to expire, because `sign-relay` already shows that.

### `multi-signer`

Two approvers on one withdrawal. Each cold key has its own PDA. The 1,000 tokens belong to a Token program multisig whose two signers are those PDAs, so neither approver can move them alone.

1. One execution message names both cold keys as signers.
2. Each key signs the same bytes on its own machine. Here the second key signs first.
3. The hot key sends each signature with its key's index in the message.
4. A relay with one signature is rejected with `MissingRequiredSignature`.
5. A relay with both lands. Both PDAs are promoted to signers for the one `TransferChecked`.

It costs about 16,000 compute units. The execution message is 421 bytes.

### `failed-attempt`

Shows what a failed relay leaves behind.

1. The cold key signs a transfer the PDA cannot afford.
2. The relay is sent without simulation, so it lands on chain and fails. The relayer pays the fee. The nonce is rolled back with everything else.
3. The PDA is funded.
4. The same signed bytes are relayed again and land. Nothing is signed again.

A durable nonce transaction that landed and failed would have used up its nonce.

### `deadline`

Signs a transfer that is valid for 20 slots. The example waits past the deadline and relays. The relay is rejected with Lighthouse's `AssertionFailed`. No funds move and the nonce is unchanged.

### `cancel`

Cancels an action that has already been signed.

1. The cold key signs a transfer.
2. In the same session it signs a cancellation over the same nonce. A cancellation is an execution message with no action and a random salt.
3. The hot key relays the cancellation. It only advances the nonce.
4. The transfer is relayed and rejected with `NonceMismatch`. The recipient's balance stays at zero.

### `migrate`

Moves everything a cold key controls to its PDA. The cold key starts out with:

- SOL and tokens.
- The mint and freeze authority of a mint.
- The staker, withdrawer, and lockup custodian roles of a stake account.

One transaction hands all of it to the key's PDA. Then the cold key signs one execution message, and the PDA spends SOL, sends tokens, mints, freezes a token account, and withdraws from the locked stake. The migration costs about 66,000 to 71,000 compute units. The follow-up costs about 41,000 to 47,000.

The migration is "checked":

- It is a durable nonce transaction signed by the cold key. This is the last one the cold key needs.
- Inside it is an `Execute` from the same key that lets the PDA sign. The cold key is also a relay signer of that `Execute`, so its signature on the transaction reaches the handover instructions.
- Both signatures are required. The stake program's `AuthorizeChecked` and `SetLockupChecked` require the new authority to sign. If the PDA cannot act, the migration fails and nothing moves.

The example shows the failure first. The cold key sends the same handover on its own, without the PDA signing. It is rejected with a missing signature.

### `parallel`

Signs three transfers in one session and relays them in a different order. A nonce account holds one nonce value, so actions signed over the same account land one after the other. Here each transfer names its own nonce account. All three accounts have the same PDA as authority. Each transfer lands on its own.

### `airgapped`

Splits the flow into three steps: prepare online, review and sign offline, relay online.

1. The online side builds the unsigned execution message and hands its bytes to the cold machine.
2. The offline step is a function that is not given a client, so it cannot make a network call. It checks that the first instruction is `ConsumeNonce` for the programmatic signer program and that the action is one System transfer. It prints the signers, the nonce account, the nonce, and the transfer with its amount, source, and destination. Then it signs the same bytes and hands back the 64-byte signature.
3. The online side puts the signature and the message into an `Execute` instruction and relays it.

## The two layers

```text
relay transaction        signed by the hot relayer, fresh blockhash, pays the fee, about 475 bytes, v1
└─ Execute instruction   to the programmatic signer program, carrying the authority signatures, 127 bytes of data
   └─ execution message      signed by the cold authority, no blockhash, no expiry, 259 bytes, v1
      ├─ ConsumeNonce        the nonce account and its authority, the PDA
      └─ the action          an ordinary System transfer from the PDA
```

- **The cold key signs the bytes of the execution message.** It is a v1 transaction message, so a hardware wallet or custody system can decode it and show the action before signing.
- **The first instruction is always `ConsumeNonce`.** It names the nonce account and its authority. It is a marker: the program reads it and never runs it. The message's blockhash field holds the nonce value it consumes.
- **The cold key and its PDA are both signers of the execution message.** A PDA cannot sign a real transaction. The program checks the cold key's signature, then signs for the PDA by CPI when it runs the action.
- **`Execute` carries the message without its account keys.** The keys are the instruction's accounts, so each appears once in the relay transaction.

[`ts/kit/src/lib/signer.ts`](ts/kit/src/lib/signer.ts) builds the execution message in TypeScript. In Rust, `spl-programmatic-signer-core` builds it and `spl-ed25519-programmatic-signer-interface` signs it.

## What crosses the air gap

The cold side needs one thing from the network: the nonce value. It hands the relayer the execution message and one signature per authority.

- In Rust, `sign_and_execute` returns both, already packed into the `Execute` instruction. `sign_execution_message` returns the signatures alone, each with its key's index in the message.
- In TypeScript, they are the bytes `executionMessage` built and the signature `signBytes` produced.

The cold side can also receive the execution message instead of building it. `airgapped` does this. The online side builds the unsigned message. The cold side decodes it, shows the action, signs the bytes, and returns only the 64-byte signature.

Neither client defines a file format for the handoff. Serialize the bytes in whatever way your air gap requires.

The relayer cannot change the amount, the recipient, or the nonce. Any such change invalidates the signature. It chooses when to relay, the blockhash, the fee payer, and the compute budget.

The next nonce is known before anything is sent. An SPL nonce advances to `sha256(tag, program, account, current, sha256(execution message))`. Because of this, you can sign a chain of actions up front, each valid only after the one before. The examples check this value after relaying.

## Common gotchas

**A replay and an edited relay fail with different errors.** A replayed message fails with `NonceMismatch`, `custom program error: 0x2`. An edited one fails with `InvalidSignature`, `0x9`. The program checks the nonce first, so an edited replay reports `NonceMismatch`. `sign-relay` triggers both.

**The execution message must carry no transaction config.** `Execute` does not carry one, and the program checks the signature against the message with an empty config. The signing helper rejects a message that sets a compute unit limit or a priority fee. Those apply only to a top-level transaction. Set the budget on the relay transaction. The Anza CLI rejects a config it is handed unless you pass `--strip-transaction-config`. These examples never set one.

**Unset v1 limits are zero.** The relay transaction is v1, so state its compute unit limit and loaded-accounts limit. The TypeScript client measures both by simulating before it sends, as the Anza CLI does. The Rust examples request 200,000 compute units and 4 MB. A SOL transfer uses about 10,000 compute units. The two-approver withdrawal in `multi-signer` uses about 16,000.

**The nonce authority has to be a PDA or a relay signer.** `ConsumeNonce` names the nonce account's authority, and the program accepts only an authority it can sign for: a PDA whose cold key signed the message, or a relay signer. A key that only signed the message could never sign a later `WithdrawNonce` or `CloseNonce`, so it is rejected with `MissingRequiredSignature`. The examples create every nonce account with the PDA as authority.

**Each authority has its own PDA. There is no shared one.** A PDA is derived from a single cold key. Two approvers are two PDAs. An action needs both only if something it touches requires both to sign, such as the Token multisig in `multi-signer`. A plain transfer out of one PDA never needs the other.

**Each signature names its signer's index.** `Execute` takes each signature with the index of its key among the message's signers. That is not the order the approvers signed in or were listed in, and the signatures can arrive in any order. `multi-signer` reads each index back from the message. Every signer of the message has to be covered: by a signature, by being the PDA of a key that signed, or by being a relay signer. Otherwise the program returns `MissingRequiredSignature`.

**There is no built-in deadline. Add one with an instruction.** An execution message stays valid until its nonce advances, and a relay that fails does not advance it. The upstream docs say to put an instruction that fails after the deadline into the execution message. These examples use [Lighthouse](https://github.com/Jac0xb/lighthouse)'s `AssertSysvarClock`, right after `ConsumeNonce`. Lighthouse is a third-party program with an immutable mainnet deployment. The local validator loads a copy: the dump the pinned repo keeps as a test fixture. The instruction comes from `lighthouse-sdk`, in both languages. The deadline is a slot, not a time.

**A cancellation has to be signed by the cold key too.** The nonce account's authority is the PDA, so nothing online can advance the nonce on its own. To cancel, relay a second execution message over the same nonce. That one needs the cold key's signature. Sign it in the same session as the action, and the cold key does not have to come back online to cancel. Core's `cancellation_message` adds a salt as an account. With a random salt, the next nonce cannot be worked out until the salt is chosen. The Anza CLI's `nonce advance` does the same, with a random salt by default.

**The old owner signs the transaction. Make it a relay signer.** In a migration the instructions need two signers: the PDA, which the program signs for, and the cold key as the current owner. The cold key signs the relay transaction. That signature reaches the instructions only if `Execute` lists the cold key's index in `relay_signers`. The cold key also signs the execution message, which is what lets the program sign for the PDA. The Anza CLI calls these "forwarded signers" and takes them with `--relay-signer`.

**A lockup custodian is one more authority to move.** While a stake lockup is in force, changing the withdrawer or withdrawing also needs the custodian's signature. `migrate` moves the withdrawer while the cold key is still custodian, then moves the custodian. Afterwards the PDA is both, and it passes itself as custodian when it withdraws.

**The PDA cannot pay the fee.** The execution message's first account has to be a writable signer, usually the PDA, but the message never runs as a transaction. A real fee payer, funded and online, has to sign the relay transaction. In the Anza CLI that is the configured keypair. Here it is a freshly airdropped key.

**Kit cannot compile the execution message.** Kit only lists an account in a compiled message if it is the fee payer or appears in an instruction, and the cold key is in neither. Kit also orders accounts differently from core. So [`signer.ts`](ts/kit/src/lib/signer.ts) compiles the message itself, the way core's `execution_message` does, and serializes it with kit's v1 encoder. Both languages sign the same bytes and get the same next nonce. The wire tests compare bytes.

**The PDA pays rent, so keep SOL in it.** It is a System-owned address with lamports. An execution message can carry `CreateAssociatedTokenAccountIdempotent` with the PDA as payer. `token-transfer` creates the recipient's account this way. A PDA that holds only tokens cannot do that. The action runs one CPI level below `Execute`, so each program it calls sits one level deeper than in a plain transaction.

**The Anza CLI dumps legacy messages.** `solana transfer --sign-only --dump-transaction-message` emits a legacy message. The program accepts only v1, so a CLI-built action has to be recompiled before signing. The examples build the execution message directly.

**Neither client creates a nonce account in one call.** A nonce account is a System `CreateAccount` owned by the program followed by `InitializeNonce`, in one transaction. `create_nonce_account` in [`rust/src/spl_nonce.rs`](rust/src/spl_nonce.rs) and `createNonceAccount` in [`ts/kit/src/lib/spl-nonce.ts`](ts/kit/src/lib/spl-nonce.ts) send both. The JavaScript client also cannot build the execution message or compute the next nonce. [`ts/kit/src/lib/signer.ts`](ts/kit/src/lib/signer.ts) and `nextNonce` fill those gaps. [`ts/kit/test/wire.test.ts`](ts/kit/test/wire.test.ts) checks the result against what the Rust crates produce.

**The generated parsers do not check the program or the instruction.** `parseConsumeNonceInstruction` and `parseTransferSolInstruction` check only the number of accounts. They decode the data of any instruction they are given. Before parsing, compare the instruction's program address and identify the instruction, as `airgapped` does.

## Version requirements

| Component | Minimum | Why |
|---|---|---|
| Anza CLI / Agave | 4.4.1 | the version these examples are pinned to; v1 transactions, which the relay uses, need 4.2.0 |
| `programmatic-signer` | commit `079d4c3` (11 Dec 2026), tag `ed25519-interface@v1.0.0` | the program is built from this commit; it has no binary release |
| `spl-programmatic-signer-core` | 1.0.0 | the execution message, the `Execute` instruction, nonce state, the next-nonce derivation, and program errors |
| `spl-ed25519-programmatic-signer-interface` | 1.0.0 | the program id, and signing the execution message with Ed25519 |
| `@solana-program/ed25519-programmatic-signer` | 2.0.0 | the generated kit client and program plugin |
| Rust | 1.100.0 | the toolchain the upstream workspace builds with |
| `solana-message` | 5.1.0 | the version core uses; one `v1::Message` type across the crates and these examples |
| `solana-rpc-client` | 4.4.2, below 4.5 | 4.5 moves to `solana-message` 6, a second `v1::Message` type |
| `wincode`, `solana-bincode` | 0.6.3, 4.0.0 | `airgapped`: decode the received message and the System instruction inside it |
| `@solana/kit` | 8.6.0 | the v1 compiled-message codec, `decompileTransactionMessage`, and `signBytes` |
| `@solana/kit-plugin-rpc`, `@solana/kit-plugin-signer` | 0.23.0 | the plugin client: a funded payer, and v1 transactions planned, sized by simulation, and sent |
| `@solana-program/system` | 0.16.0 | the System program plugin, and the System nonce helpers for the durable nonce comparison |
| `spl-token-interface` | 3.0.0 | the version the upstream workspace pins; `spl-associated-token-account-interface` 2.0.0 alongside it |
| `@solana-program/token` | 0.18.0 | the Token program plugin and its instructions |
| `solana-stake-interface`, `@solana-program/stake` | 5.1.1, 0.11.0 | the stake instructions and account state `migrate` uses; the crate is the version the Anza CLI builds `migrate stake` with |
| Lighthouse | mainnet deployment `L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95`, from the pinned repo's test fixture | the assertion program `deadline` uses |
| `lighthouse-sdk` | 3.0.0 (crates.io and npm) | builds the Lighthouse instruction and names its error code |

## Configuration

Every example reads its settings from the environment.

| Variable | Default | Used by |
|---|---|---|
| `PSIGNER_RPC_URL` | `http://127.0.0.1:8899` | all examples |
| `PSIGNER_RPC_SUBSCRIPTIONS_URL` | `ws://127.0.0.1:8900` | TypeScript examples |
| `PSIGNER_SKIP_EXPIRY` | unset | set to any value to relay without waiting for the signing-time blockhash to expire |
| `PSIGNER_COMMIT` | set by `just` | the pinned commit the scripts clone |

## Testing

```sh
just test   # offline: the execution message, the Execute instruction, the cancellation, and the next nonce
just demo   # every example against a fresh validator; each checks its own result
just check  # format, lint, typecheck, and the offline tests
```

CI runs `just check` and `just demo`.

**Offline tests.** They pin, for one fixed set of inputs, the bytes the Rust crates produce: the execution message for one and two authorities, the `Execute` instruction data, the cancellation message, and the next nonce. [`rust/tests/wire.rs`](rust/tests/wire.rs) checks the crates. [`ts/kit/test/wire.test.ts`](ts/kit/test/wire.test.ts) checks the TypeScript helpers against the same values.

**Live tests.** The examples are the live tests. Each exits non-zero unless the relay landed and the funds arrived. All but `airgapped` also check that the nonce advanced to the value computed at signing time. Some require more:

- `sign-relay`: a relay with the amount edited and a replay are both rejected.
- `multi-signer`: the one-signature relay is rejected.
- `failed-attempt`: the first relay fails on chain with the nonce unchanged.
- `deadline`: the late relay is rejected with the nonce unchanged.
- `cancel`: the cancelled action is rejected with the funds unmoved.
- `migrate`: the handover without the new owner is rejected. Every balance, every authority, and the lockup are checked after each of its two transactions.
- `parallel`: all three transfers land out of order, with each nonce advanced.
- `airgapped`: the transfer signed offline lands.

## Layout

```
rust/src/bin/         Rust example binaries, one per example
rust/src/             the Rust library they share
rust/tests/           offline tests
ts/kit/src/           @solana/kit example scripts, one per example
ts/kit/src/lib/       the modules they share
ts/kit/test/          offline tests
scripts/              validator and program build
```

Runnable examples are separate from the code they share. A file directly under `rust/src/bin/` or `ts/kit/src/` is an entry point. It runs top to bottom and has a `just` recipe.

The library modules have matching names in both languages:

- `cluster` connects with a funded key and checks the programs are deployed.
- `spl_nonce` (`spl-nonce` in TypeScript) creates SPL nonce accounts and computes the next value.
- `signer`, in TypeScript only, builds the execution message, the cancellation, and the input of `Execute`. In Rust the core crate does this.
- `token` holds the token helpers the examples need. In Rust that includes the mint setup and the PDA's withdrawal.
- `durable_nonce` (`durable-nonce` in TypeScript) is the durable nonce flow, for comparison.

## Additional resources

- [Programmatic Signer docs](https://www.solana-program.com/docs/programmatic-signer)
- [solana-program/programmatic-signer](https://github.com/solana-program/programmatic-signer)
- [Woody4618/nonce-replacement-demo](https://github.com/Woody4618/nonce-replacement-demo), the same flow driven through the Anza CLI on devnet
