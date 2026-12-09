# upgrades-examples

Working examples for Solana network upgrades, in Rust, TypeScript, Python, and Go. Companion to [solana.com/upgrades](https://solana.com/upgrades).

| Upgrade | Examples | Docs |
|---|---|---|
| Transaction v1 (SIMD-0385) | [`transaction-v1/`](transaction-v1) | [Larger Transaction Sizes](https://solana.com/upgrades/larger-transaction-sizes) |
| Durable nonce replacement | [`nonce-migration/`](nonce-migration), Anza and Vector backends | [Programmatic Signer](https://www.solana-program.com/docs/programmatic-signer), [Vector](https://github.com/blueshift-gg/vector) |
| Reduced rent | [`reduced-rent/`](reduced-rent), a wallet page that reclaims excess rent from token accounts | [Reduced Rent](https://solana.com/upgrades/reduced-rent) |

Each directory is self-contained, with its own `Justfile` and README. Run `just` from inside it.
