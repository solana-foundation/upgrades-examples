//! Two cold approvers sign one token withdrawal on separate machines, and a
//! hot key relays it once it holds both signatures.
//!
//! Each cold key has its own PDA. The tokens belong to a Token program
//! multisig whose two signers are those PDAs, so neither approver can move
//! them alone. Both keys sign the same execution message; relaying with one
//! signature is rejected, and relaying with both lands.
//!
//! Run with `just multi-signer`.

use anyhow::{bail, Context, Result};
use psigner::cluster::{
    assert_programs_deployed, client, compute_units, funded_keypair, send_transaction,
    transaction_size,
};
use psigner::spl_nonce::{create_nonce_account, fetch_nonce, next_nonce};
use psigner::token::{create_mint, fetch_balance, mint_to_ata, ui_amount, DECIMALS};
use solana_instruction_error::InstructionError;
use solana_keypair::Keypair;
use solana_program_pack::Pack;
use solana_rpc_client_api::client_error::Error as ClientError;
use solana_signature::Signature;
use solana_signer::Signer;
use solana_system_interface::instruction as system_instruction;
use solana_transaction_error::TransactionError;
use spl_associated_token_account_interface::address::get_associated_token_address;
use spl_associated_token_account_interface::instruction::create_associated_token_account_idempotent;
use spl_ed25519_programmatic_signer_interface::signing::sign_execution_message;
use spl_ed25519_programmatic_signer_interface::ID as PROGRAM;
use spl_programmatic_signer_core::instruction::execute;
use spl_programmatic_signer_core::message::execution_message;
use spl_programmatic_signer_core::pda::ProgrammaticSigner;
use spl_token_interface::instruction::{initialize_multisig2, transfer_checked};
use spl_token_interface::state::Multisig;
use spl_token_interface::ID as TOKEN_PROGRAM;

/// 1,000 tokens at six decimals: what the multisig holds.
const SUPPLY: u64 = 1_000_000_000;
/// 250 tokens: what the withdrawal moves.
const AMOUNT: u64 = 250_000_000;

fn main() -> Result<()> {
    let client = client();
    assert_programs_deployed(&client)?;

    let relayer = funded_keypair(&client, 5_000_000_000)?;
    let first = Keypair::new();
    let second = Keypair::new();
    let first_pda = ProgrammaticSigner::derive_address(&PROGRAM, &first.pubkey());
    let second_pda = ProgrammaticSigner::derive_address(&PROGRAM, &second.pubkey());
    let recipient = Keypair::new().pubkey();

    println!("== setup: a 2-of-2 multisig holds 1,000 tokens ==");
    println!("  first approver:  {} (cold)", first.pubkey());
    println!("  its pda:         {first_pda}");
    println!("  second approver: {} (cold)", second.pubkey());
    println!("  its pda:         {second_pda}");

    // Create the 2-of-2 multisig: a Token program account that lists both PDAs
    // as signers with a threshold of 2. The relayer pays its rent. Creating it
    // needs no cold signature, because the PDAs are only recorded as signers
    // here; they sign later, when tokens are withdrawn.
    let multisig = Keypair::new();
    let rent = client.get_minimum_balance_for_rent_exemption(Multisig::LEN)?;
    send_transaction(
        &client,
        &relayer,
        &[
            system_instruction::create_account(
                &relayer.pubkey(),
                &multisig.pubkey(),
                rent,
                Multisig::LEN as u64,
                &TOKEN_PROGRAM,
            ),
            initialize_multisig2(
                &TOKEN_PROGRAM,
                &multisig.pubkey(),
                &[&first_pda, &second_pda],
                2,
            )?,
        ],
        &[&relayer, &multisig],
    )
    .context("failed to create the multisig")?;
    let multisig = multisig.pubkey();
    let mint = create_mint(&client, &relayer)?;
    let multisig_account = mint_to_ata(&client, &relayer, &mint, &multisig, SUPPLY)?;
    let recipient_account = get_associated_token_address(&recipient, &mint);
    send_transaction(
        &client,
        &relayer,
        &[create_associated_token_account_idempotent(
            &relayer.pubkey(),
            &recipient,
            &mint,
            &TOKEN_PROGRAM,
        )],
        &[&relayer],
    )?;
    println!("  multisig:        {multisig} (needs both PDAs)");
    println!(
        "  its account:     {multisig_account} holds {}",
        ui_amount(fetch_balance(&client, &multisig_account)?)
    );

    // The withdrawal needs one nonce account, as every action does. A nonce
    // account has a single authority, so one of the two PDAs has to be chosen;
    // this uses the first.
    let nonce_account = create_nonce_account(&client, &relayer, &first_pda)?;
    let nonce = fetch_nonce(&client, &nonce_account)?.nonce;
    println!("  nonce account:   {nonce_account}");
    println!("  nonce:           {nonce}");

    // Build the message the approvers will sign. This happens once, on any
    // machine, and needs no key: a TransferChecked out of the multisig's token
    // account, with both PDAs as its signers, in an execution message that
    // consumes the first PDA's nonce and lists both cold keys as signers.
    println!("\n== the execution message both approvers sign ==");
    let transfer = transfer_checked(
        &TOKEN_PROGRAM,
        &multisig_account,
        &mint,
        &recipient_account,
        &multisig,
        &[&first_pda, &second_pda],
        AMOUNT,
        DECIMALS,
    )?;
    let execution = execution_message(
        &PROGRAM,
        &nonce_account,
        &first_pda,
        nonce,
        &[transfer],
        &[first.pubkey(), second.pubkey()],
    )?;
    let next_nonce_value = next_nonce(&nonce_account, &execution);
    println!(
        "  execution message: {} bytes, {} required signers (both PDAs and both cold keys)",
        execution.serialize().len(),
        execution.header.num_required_signatures
    );

    // Each approver signs the execution message's bytes on its own machine,
    // with only its own key. Each signature carries the index of its signer in
    // the message, so the relayer needs no positions of its own and the
    // approvers can sign in any order. Here the second one signs first.
    println!("\n== signing on each cold side ==");
    let second_signature = sign_execution_message(&execution, &[&second])?;
    println!(
        "  second approver: account {}, {}",
        second_signature[0].account_index, second_signature[0].signature
    );
    let first_signature = sign_execution_message(&execution, &[&first])?;
    println!(
        "  first approver:  account {}, {}",
        first_signature[0].account_index, first_signature[0].signature
    );

    // The hot side. First relay with only the first approver's signature. The
    // program rejects it: the second cold key is a required signer of the
    // message with no signature, and the second PDA has no authority behind it.
    println!("\n== relayed with one signature ==");
    expect_missing_signature(send_transaction(
        &client,
        &relayer,
        &[execute(
            &PROGRAM,
            first_signature.clone(),
            vec![],
            &execution,
        )],
        &[&relayer],
    ))?;

    println!("\n== relayed with both ==");
    let both = [second_signature, first_signature].concat();
    let relay = [execute(&PROGRAM, both, vec![], &execution)];
    println!(
        "  Execute instruction: {} bytes of data",
        relay[0].data.len()
    );
    println!(
        "  relay transaction:   {} bytes",
        transaction_size(&relayer.pubkey(), &relay)?
    );
    let landed = send_transaction(&client, &relayer, &relay, &[&relayer])?;
    println!("  landed:        {landed}");
    if let Some(units) = compute_units(&client, &landed)? {
        println!("  compute units: {units}");
    }

    println!("\n== read back ==");
    let received = fetch_balance(&client, &recipient_account)?;
    println!(
        "  recipient account: {recipient_account} holds {}",
        ui_amount(received)
    );
    if received != AMOUNT {
        bail!("expected the recipient to hold {AMOUNT}");
    }
    let left = fetch_balance(&client, &multisig_account)?;
    println!("  multisig account:  holds {}", ui_amount(left));
    if left != SUPPLY - AMOUNT {
        bail!("expected the multisig to hold {}", SUPPLY - AMOUNT);
    }
    let advanced = fetch_nonce(&client, &nonce_account)?.nonce;
    println!("  nonce after:       {advanced}");
    println!("  expected:          {next_nonce_value}");
    if advanced != next_nonce_value {
        bail!("the nonce did not advance to the value computed at signing time");
    }
    Ok(())
}

/// Fails unless a relay was rejected with `MissingRequiredSignature`.
fn expect_missing_signature(relay: Result<Signature>) -> Result<()> {
    let error = match relay {
        Ok(signature) => {
            bail!("expected MissingRequiredSignature, but the relay landed as {signature}")
        }
        Err(error) => error,
    };
    let rejection = error
        .downcast_ref::<ClientError>()
        .and_then(ClientError::get_transaction_error);
    match rejection {
        Some(TransactionError::InstructionError(_, InstructionError::MissingRequiredSignature)) => {
            println!("  rejected: missing required signature");
            Ok(())
        }
        _ => Err(error.context("expected MissingRequiredSignature")),
    }
}
