//! Shared helpers for the programmatic signer examples.
//!
//! The programmatic signer replaces a durable nonce transaction with two
//! layers:
//!
//! ```text
//! relay transaction        signed by the hot relayer, fresh blockhash, pays the fee, v1
//! └─ Execute instruction   to the programmatic signer program; carries the authority signatures
//!    └─ execution message      v1 message the cold key signs; ix[0] is the ConsumeNonce marker,
//!                              the lifetime specifier is the nonce, no transaction config
//!       └─ the action          ordinary instructions, run by CPI with the PDA as signer
//! ```
//!
//! `spl-programmatic-signer-core` builds the execution message and the
//! `Execute` instruction, and `spl-ed25519-programmatic-signer-interface` signs
//! the message with the cold key. The modules here hold what those crates
//! lack, plus setup for the examples.

pub mod cluster;
pub mod durable_nonce;
pub mod spl_nonce;
pub mod token;

/// Default JSON-RPC endpoint of a local `solana-test-validator`.
pub const DEFAULT_RPC_URL: &str = "http://127.0.0.1:8899";
