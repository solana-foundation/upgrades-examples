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
3. **Sign.** The page hands every transaction to the wallet's `signAllTransactions`, so it is one approval however many transactions there are.
4. **Send.** Each signed transaction is sent and confirmed independently, then read back with `getTransaction`. The summary totals what each one actually moved, from its accounts' pre- and post-balances, and the fee it was charged, which counts transactions that landed but failed. Reading the chain rather than the scan keeps the summary honest when the scan is stale: a tab left open after reclaiming elsewhere reports nothing reclaimed, not the old excess.

### Why v1

The 64-address cap binds well before the size limit: 61 withdrawals across both programs serialize to 2,658 of v1's 4,096 bytes. A v0 transaction fits at most 27 withdrawals from one program in its 1,232 bytes, before any Compute Budget instructions, so the same accounts take more than twice as many transactions.

Each transaction's `TransactionConfig`:

| Field | Value | Why |
|---|---|---|
| `computeUnitLimit` | 3,000 per withdrawal | Token (P-token) uses 276 CU per withdrawal and Token-2022 about 1,400 |
| `loadedAccountsDataSizeLimit` | 4 MiB | Token-2022's program data alone is about 1.4 MB on mainnet; an unset limit is zero, not a default |
| `priorityFeeLamports` | 5,000 | a total in lamports under v1, not a per-CU price |

### What it skips

- **Wrapped SOL.** A native account's lamports above the minimum are its token balance, and `WithdrawExcessLamports` rejects it with `NativeNotSupported`.
- **Mints and multisigs.** The same instruction reclaims them, signed by the mint authority, by the mint itself once its authority is revoked, or by the multisig's signers. This page only scans the token accounts a wallet owns.
- **Program-owned accounts.** The token programs can only move lamports out of accounts they own. A program reclaims from its own PDAs with an instruction of its own; see [program-examples `basics/realloc`](https://github.com/solana-foundation/program-examples/tree/main/basics/realloc).
- **Wallets that cannot batch.** For a wallet without v1 support, or one that cannot sign without sending, the reclaim button is disabled and a notice says why.

## Testing

```sh
just test    # Surfnet suite, no validator needed
just check   # what CI runs: fmt-check, lint, typecheck, test, build
```

[`test/reclaim.test.ts`](ts/reclaim/test/reclaim.test.ts) boots a Surfnet in-process with [`@solana/surfpool`](https://www.npmjs.com/package/@solana/surfpool) and seeds 100 Token and 50 Token-2022 accounts for one owner, each at the pre-reduction minimum of `(data length + 128) × 6,960` lamports, alongside a wrapped SOL account and a fresh account at the current minimum, neither of which may be picked up. It then checks that:

- the scan finds exactly the 150 over-funded accounts,
- they pack into three v1 transactions of 62, 61, and 27 withdrawals, each within 64 addresses and 4,096 bytes,
- one `signAllTransactions` pass, stood in for by the owner's keypair, reclaims all of them, and the summary matches both the scan and the chain: the reclaimed total equals the scanned excess, the fees are one signature plus the priority fee per transaction, the owner's balance moves by reclaimed minus fees, nothing is left to reclaim, and every token balance is unchanged,
- re-sending an already-reclaimed scan reports nothing reclaimed and only the fee it paid.

Surfpool's `sendTransaction` looks up the mint of every token account a transaction touches and fails if it is missing, even though simulation passes, so [`scripts/seed.ts`](ts/reclaim/scripts/seed.ts) writes a mint account for each token account it creates.

## Layout

```
ts/reclaim/app/          Next.js app: layout, wallet and connection providers, the page
ts/reclaim/components/   the reclaim flow (scan, notice, sign, summary), network select, public RPC warning
ts/reclaim/lib/          scan, batch, build, and send, shared by the page and the tests
ts/reclaim/test/         the Surfnet test suite
ts/reclaim/scripts/      Surfnet seeding, shared by the tests and `just surfnet`
```

## Additional resources

- [Reduced Rent - solana.com](https://solana.com/upgrades/reduced-rent)
- [Withdraw Excess Lamports - solana.com/docs](https://solana.com/docs/tokens/advanced/withdraw-excess-lamports)
- [`withdraw_excess_lamports.rs`](https://github.com/solana-program/token/blob/main/pinocchio/program/src/processor/withdraw_excess_lamports.rs), the P-token processor
