# reduced-rent

A wallet page that finds the SOL a connected wallet's Token and Token-2022 accounts hold above the [reduced](https://solana.com/upgrades/reduced-rent) rent-exempt minimum, and withdraws all of it back to the wallet in as few v1 transactions as it fits in, with one wallet approval. Built on the [`@solana/wallet-adapter` example](https://github.com/solana-foundation/solana-web3.js/tree/main/examples/wallet-adapter) for `@solana/web3.js` 3.x.

Every account opened before the reduction still holds the old deposit: 2,039,280 lamports for a 165-byte token account, against 754,475 at the time of writing on mainnet. `WithdrawExcessLamports` moves the difference out without closing the account or touching its tokens.

## Quick start

```sh
just setup
just test   # seed 150 over-funded accounts on an in-process Surfnet, reclaim them all
just dev    # http://localhost:3000
```

`@solana/surfpool` ships native builds for macOS (x64 and arm64) and x64 Linux (glibc) only, so `just test` and `just surfnet` need one of those.

The public mainnet RPC rejects browser requests, so set `NEXT_PUBLIC_MAINNET_RPC_URL` in `ts/reclaim/.env.local` before scanning mainnet ([`.env.example`](ts/reclaim/.env.example)).

To drive the page against accounts you control, start a local Surfnet seeded for your wallet and point the page at it:

```sh
just surfnet <wallet address>   # prints the two variables below, then keeps Surfnet up until Ctrl-C
NEXT_PUBLIC_RPC_URL=http://127.0.0.1:… NEXT_PUBLIC_WS_URL=ws://127.0.0.1:… just dev
```

## How it works

[`lib/reclaim.ts`](ts/reclaim/lib/reclaim.ts) holds every step and no React, so the page and the tests run the same code.

1. **Scan.** `getTokenAccountsByOwner` once per token program. Each account's minimum is `getMinimumBalanceForRentExemption` for its data length, read from the cluster rather than hard-coded, since rent is changing again in later phases. Its excess is whatever it holds above that.
2. **Batch.** One `WithdrawExcessLamports` per account, from `@solana-program/token` or `@solana-program/token-2022`. A v1 message is rejected above 64 account addresses, and every batch spends one on the owner (fee payer, authority, and destination) and one on each token program it calls, so a transaction carries 62 withdrawals from one program or 61 across both.
3. **Size.** Each batch becomes a kit v1 message (`createTransactionMessage({ version: 1 })`) with provisory resource limits, and `estimateResourceLimitsFactory({ rpc: connection.rpc })` simulates it to measure what it uses. The loaded accounts data size limit is set to that measurement and the compute unit limit to 10% above it, which costs nothing under v1's flat priority fee. If any batch fails to simulate, nothing is sent and the page asks for a rescan. The compiled message is handed over as a `@solana/web3.js` `VersionedTransaction`, the type wallet-adapter signs.
4. **Sign.** The page hands every transaction to the wallet's `signAllTransactions`, so it is one approval however many transactions there are.
5. **Send.** Each signed transaction is sent and confirmed independently, then read back with `getTransaction`, and comes back as one of four results:

   | Result | Meaning | Counted in the totals |
   |---|---|---|
   | `reclaimed` | landed and succeeded | its accounts' balance changes and its fee |
   | `failed` | landed and failed, so nothing moved | its fee |
   | `unknown` | may have landed, but the RPC never returned it, e.g. after a confirmation error | nothing; the totals are shown as lower bounds and it is linked so you can check |
   | `dropped` | certainly never landed: the RPC rejected it, or its blockhash expired | nothing; it cost nothing |

   Every transaction the RPC accepted is looked up before it is classified, whatever went wrong while confirming it. The page shows the summary whenever anything may have landed. Reading the chain rather than the scan keeps it honest when the scan is stale: a tab left open after reclaiming elsewhere reports nothing reclaimed, not the old excess.

### Why v1

The 64-address cap binds well before the size limit: 61 withdrawals across both programs serialize to 2,658 of v1's 4,096 bytes. A v0 transaction fits at most 27 withdrawals from one program in its 1,232 bytes, before any Compute Budget instructions, so the same accounts take more than twice as many transactions.

Each transaction's `TransactionConfig`:

| Field | Value | Why |
|---|---|---|
| `computeUnitLimit` | simulated, plus 10% | what the batch consumes: 17,112 CU for 62 Token withdrawals on Surfnet, 42,757 for 61 across both programs |
| `loadedAccountsDataSizeLimit` | simulated | the program data and accounts the batch loads: 114,783 bytes for Token alone, 730,814 once Token-2022 is in; an unset limit is zero, not a default |
| `priorityFeeLamports` | 5,000, or `NEXT_PUBLIC_PRIORITY_FEE_LAMPORTS` | a pricing decision simulation cannot measure; a total in lamports under v1, not a per-CU price |

### What it skips

- **Wrapped SOL.** A native account's lamports above the minimum are its token balance, and `WithdrawExcessLamports` rejects it with `NativeNotSupported`.
- **Mints and multisigs.** The same instruction reclaims them, signed by the mint authority, by the mint itself once its authority is revoked, or by the multisig's signers. This page only scans the token accounts a wallet owns.
- **Program-owned accounts.** The token programs can only move lamports out of accounts they own. A program reclaims from its own PDAs with an instruction of its own; see [program-examples `basics/realloc`](https://github.com/solana-foundation/program-examples/tree/main/basics/realloc).
- **Wallets that cannot batch.** For a wallet without v1 support, or one that cannot sign without sending, the reclaim button is disabled and a notice says why.
- **Reclaims that cost more than they return.** If the estimated fees for all its transactions reach the total excess, the reclaim button is disabled.

## Testing

```sh
just test    # both suites, no validator needed
just check   # what CI runs: fmt-check, lint, typecheck, test, build
```

[`test/reclaim.test.ts`](ts/reclaim/test/reclaim.test.ts) boots a Surfnet in-process with [`@solana/surfpool`](https://www.npmjs.com/package/@solana/surfpool) and seeds 100 Token and 50 Token-2022 accounts for one owner, each at the pre-reduction minimum of `(data length + 128) × 6,960` lamports, alongside a wrapped SOL account and a fresh account at the current minimum, neither of which may be picked up. It then checks that:

- the scan finds exactly the 150 over-funded accounts,
- they pack into three v1 transactions of 62, 61, and 27 withdrawals, each within 64 addresses and 4,096 bytes and carrying simulated resource limits,
- one `signAllTransactions` pass, stood in for by the owner's keypair, reclaims all of them, and the summary matches both the scan and the chain: the reclaimed total equals the scanned excess, the fees are one signature plus the priority fee per transaction, the owner's balance moves by reclaimed minus fees, nothing is left to reclaim, and every token balance is unchanged,
- re-sending an already-reclaimed scan reports nothing reclaimed and only the fee it paid,
- a transaction the cluster rejects comes back `dropped` and costs nothing.

[`test/send.test.ts`](ts/reclaim/test/send.test.ts) covers the outcomes a healthy Surfnet never produces, against a stubbed `Connection`: a landed failure that web3.js reports by rejecting with the raw `TransactionError`, a reclaim that landed despite a failed confirmation, a transaction the RPC never returns, one whose confirmation failed for another reason, an expired blockhash, an outright RPC rejection, and a wallet that signed over a fresher blockhash than the one planned.

Surfpool's `sendTransaction` looks up the mint of every token account a transaction touches and fails if it is missing, even though simulation passes, so [`scripts/seed.ts`](ts/reclaim/scripts/seed.ts) writes a mint account for each token account it creates.

## Layout

```
ts/reclaim/app/          Next.js app: layout, wallet and connection providers, the page
ts/reclaim/components/   the reclaim flow (scan, notice, sign, summary), network select, public RPC warning
ts/reclaim/lib/          scan, batch, build, and send, shared by the page and the tests
ts/reclaim/test/         the Surfnet suite and the stubbed send-outcome suite
ts/reclaim/scripts/      Surfnet seeding, shared by the tests and `just surfnet`
```

## Additional resources

- [Reduced Rent - solana.com](https://solana.com/upgrades/reduced-rent)
- [Withdraw Excess Lamports - solana.com/docs](https://solana.com/docs/tokens/advanced/withdraw-excess-lamports)
- [`withdraw_excess_lamports.rs`](https://github.com/solana-program/token/blob/main/pinocchio/program/src/processor/withdraw_excess_lamports.rs), the P-token processor
