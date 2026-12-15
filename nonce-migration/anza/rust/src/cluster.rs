//! Connecting to a cluster, funding keys, sending setup transactions, and
//! checking the programs are there.

use anyhow::{bail, Context, Result};
use solana_address::Address;
use solana_commitment_config::CommitmentConfig;
use solana_hash::Hash;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_message::{v1, VersionedMessage};
use solana_rpc_client::rpc_client::RpcClient;
use solana_rpc_client_api::config::{RpcSendTransactionConfig, RpcTransactionConfig};
use solana_signature::Signature;
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;
use solana_transaction_error::TransactionError;
use solana_transaction_status_client_types::option_serializer::OptionSerializer;
use solana_transaction_status_client_types::UiTransactionEncoding;
use std::thread::sleep;
use std::time::Duration;

use crate::DEFAULT_RPC_URL;

/// The budget every transaction the examples send requests.
///
/// Unset v1 limits are zero, not the legacy defaults, so each transaction
/// states them. The largest relay, the follow-up in `migrate`, uses under
/// 50,000 compute units.
const TRANSACTION_CONFIG: v1::TransactionConfig = v1::TransactionConfig::empty()
    .with_compute_unit_limit(200_000)
    .with_loaded_accounts_data_size_limit(4 * 1024 * 1024);

/// The programs the examples call: the programmatic signer, and Lighthouse,
/// which `deadline` uses.
pub const PROGRAMS: [(&str, Address); 2] = [
    (
        "Ed25519 Programmatic Signer",
        spl_ed25519_programmatic_signer_interface::ID,
    ),
    ("Lighthouse", lighthouse_sdk::ID),
];

/// Connects to the endpoint named by `PSIGNER_RPC_URL`, or a local validator,
/// at `confirmed` commitment, which every example and test uses.
pub fn client() -> RpcClient {
    let rpc_url = std::env::var("PSIGNER_RPC_URL").unwrap_or_else(|_| DEFAULT_RPC_URL.to_string());
    RpcClient::new_with_commitment(rpc_url, CommitmentConfig::confirmed())
}

/// Fails unless every program in [`PROGRAMS`] is deployed on the cluster
/// behind `client`.
///
/// Checked up front so a validator started without them names itself, rather
/// than surfacing later as a `ProgramAccountNotFound` on the relay.
pub fn assert_programs_deployed(client: &RpcClient) -> Result<()> {
    for (name, program_id) in PROGRAMS {
        let executable = client
            .get_account(&program_id)
            .map(|account| account.executable)
            .unwrap_or(false);
        if !executable {
            bail!(
                "the {name} program ({program_id}) is not deployed on this cluster; \
                 start a validator with `just validator-start`"
            );
        }
    }
    Ok(())
}

/// Creates a keypair funded by airdrop, waiting for the airdrop to confirm.
pub fn funded_keypair(client: &RpcClient, lamports: u64) -> Result<Keypair> {
    let keypair = Keypair::new();
    let signature = client
        .request_airdrop(&keypair.pubkey(), lamports)
        .context("airdrop request failed; is a local validator running?")?;
    let blockhash = client.get_latest_blockhash()?;
    client.confirm_transaction_with_spinner(
        &signature,
        &blockhash,
        CommitmentConfig::confirmed(),
    )?;
    Ok(keypair)
}

/// Sends `instructions` in one v1 transaction paid by `payer`, signed by
/// `signers`, and waits for it to confirm. Setup steps and the relay both go
/// through here: the relay is one `Execute` instruction from a hot key.
pub fn send_transaction(
    client: &RpcClient,
    payer: &Keypair,
    instructions: &[Instruction],
    signers: &[&Keypair],
) -> Result<Signature> {
    let message = v1::Message::try_compile_with_config(
        &payer.pubkey(),
        instructions,
        client.get_latest_blockhash()?,
        TRANSACTION_CONFIG,
    )
    .context("failed to compile the transaction")?;
    let transaction = VersionedTransaction::try_new(VersionedMessage::V1(message), signers)?;
    Ok(client.send_and_confirm_transaction(&transaction)?)
}

/// The wire size of the transaction [`send_transaction`] sends for
/// `instructions` paid by `payer`: the v1 message, then one signature per
/// required signer, with no count in front.
pub fn transaction_size(payer: &Address, instructions: &[Instruction]) -> Result<usize> {
    let message = v1::Message::try_compile_with_config(
        payer,
        instructions,
        Hash::default(),
        TRANSACTION_CONFIG,
    )
    .context("failed to compile the transaction")?;
    Ok(message.size() + usize::from(message.header.num_required_signatures) * 64)
}

/// Sends `instructions` like [`send_transaction`], but tells the RPC node not
/// to simulate the transaction first, and returns how it ended on chain.
///
/// An RPC node normally simulates a transaction and refuses to send one that
/// would fail. Skipping that lets a failing transaction land, which is the
/// only way to see what a failure leaves behind on chain.
pub fn send_transaction_without_preflight(
    client: &RpcClient,
    payer: &Keypair,
    instructions: &[Instruction],
    signers: &[&Keypair],
) -> Result<(Signature, Result<(), TransactionError>)> {
    let (blockhash, last_valid_block_height) =
        client.get_latest_blockhash_with_commitment(client.commitment())?;
    let message = v1::Message::try_compile_with_config(
        &payer.pubkey(),
        instructions,
        blockhash,
        TRANSACTION_CONFIG,
    )
    .context("failed to compile the transaction")?;
    let transaction = VersionedTransaction::try_new(VersionedMessage::V1(message), signers)?;
    let signature = client.send_transaction_with_config(
        &transaction,
        RpcSendTransactionConfig {
            skip_preflight: true,
            ..RpcSendTransactionConfig::default()
        },
    )?;
    // Wait until the cluster has processed it, one way or the other. A
    // transaction can also be dropped without landing. Once its blockhash has
    // expired it never will land, so stop waiting then.
    loop {
        if let Some(outcome) = client.get_signature_status(&signature)? {
            return Ok((signature, outcome));
        }
        if client.get_block_height()? > last_valid_block_height {
            bail!("transaction {signature} was dropped: its blockhash expired before it landed");
        }
        sleep(Duration::from_millis(400));
    }
}

/// Blocks until `blockhash` can no longer be used in a transaction.
///
/// A blockhash lives for 150 slots. The examples capture one when the cold key
/// signs and wait it out before relaying, which is the shortest demonstration
/// that the signed artifact does not expire with it.
pub fn wait_for_blockhash_expiry(client: &RpcClient, blockhash: &Hash) -> Result<()> {
    loop {
        if !client.is_blockhash_valid(blockhash, CommitmentConfig::confirmed())? {
            return Ok(());
        }
        sleep(Duration::from_secs(2));
    }
}

/// The compute units a confirmed transaction consumed, if the RPC reports them.
pub fn compute_units(client: &RpcClient, signature: &Signature) -> Result<Option<u64>> {
    let fetched = client.get_transaction_with_config(
        signature,
        RpcTransactionConfig {
            commitment: Some(CommitmentConfig::confirmed()),
            encoding: Some(UiTransactionEncoding::Json),
            max_supported_transaction_version: Some(1),
            min_context_slot: None,
        },
    )?;
    Ok(
        match fetched
            .transaction
            .meta
            .map(|meta| meta.compute_units_consumed)
        {
            Some(OptionSerializer::Some(units)) => Some(units),
            _ => None,
        },
    )
}
