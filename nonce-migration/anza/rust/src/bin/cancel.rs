//! Cancels an action that the cold key has already signed.
//!
//! A signature cannot be taken back. But every action uses one nonce value,
//! and a nonce value can be used only once. So an action is cancelled by
//! getting something else to use its nonce value first.
//!
//! Here the cold key signs a transfer. In the same session it also signs a
//! cancellation: a second execution message for the same nonce value, with no
//! instructions after the ConsumeNonce marker. The cancellation is relayed
//! first. It does nothing except advance the nonce. When the transfer is
//! relayed afterwards it is rejected, and no funds move.
//!
//! Run with `just cancel`.

use anyhow::{bail, Result};
use psigner::cluster::{assert_programs_deployed, client, funded_keypair, send_transaction};
use psigner::spl_nonce::{create_nonce_account, fetch_nonce, next_nonce};
use solana_hash::Hash;
use solana_instruction_error::InstructionError;
use solana_keypair::Keypair;
use solana_rpc_client_api::client_error::Error as ClientError;
use solana_signer::Signer;
use solana_system_interface::instruction as system_instruction;
use solana_transaction_error::TransactionError;
use spl_ed25519_programmatic_signer_interface::signing::sign_and_execute;
use spl_ed25519_programmatic_signer_interface::ID as PROGRAM;
use spl_programmatic_signer_core::error::Error as SignerError;
use spl_programmatic_signer_core::message::{cancellation_message, execution_message};
use spl_programmatic_signer_core::pda::ProgrammaticSigner;

const AMOUNT: u64 = 10_000_000;

fn main() -> Result<()> {
    let client = client();
    assert_programs_deployed(&client)?;

    let relayer = funded_keypair(&client, 2_000_000_000)?;
    let recipient = Keypair::new().pubkey();
    let authority = Keypair::new();
    let pda = ProgrammaticSigner::derive_address(&PROGRAM, &authority.pubkey());
    send_transaction(
        &client,
        &relayer,
        &[system_instruction::transfer(
            &relayer.pubkey(),
            &pda,
            1_000_000_000,
        )],
        &[&relayer],
    )?;
    let nonce_account = create_nonce_account(&client, &relayer, &pda)?;
    let nonce = fetch_nonce(&client, &nonce_account)?.nonce;

    println!("== setup ==");
    println!("  authority:     {} (cold)", authority.pubkey());
    println!("  pda:           {pda} (holds the funds)");
    println!("  nonce account: {nonce_account}");
    println!("  nonce:         {nonce}");

    // The cold key signs two execution messages in one session. Both use the
    // same nonce value. Only one of them can ever land: whichever lands first
    // advances the nonce, and the other then names a value that is gone.
    println!("\n== signing on the cold side ==");
    // The action is an ordinary transfer out of the PDA.
    let transfer = system_instruction::transfer(&pda, &recipient, AMOUNT);
    let action = execution_message(
        &PROGRAM,
        &nonce_account,
        &pda,
        nonce,
        &[transfer],
        &[authority.pubkey()],
    )?;
    let relay_action = [sign_and_execute(&action, &[&authority])?];
    // The cancellation. It has no instructions after ConsumeNonce, so running
    // it only advances the nonce. It also names a random salt as an account,
    // so nobody can work out the value the nonce advances to before the
    // salt is chosen. A fresh keypair's address serves as 32 unpredictable
    // bytes.
    let salt = Hash::new_from_array(Keypair::new().pubkey().to_bytes());
    let cancellation = cancellation_message(
        &PROGRAM,
        &nonce_account,
        &pda,
        nonce,
        salt,
        &[authority.pubkey()],
    )?;
    let relay_cancellation = [sign_and_execute(&cancellation, &[&authority])?];
    let next_nonce_value = next_nonce(&nonce_account, &cancellation);
    println!("  action:       transfer {AMOUNT} lamports from the PDA");
    println!("  cancellation: no instructions; only advances the nonce (salt {salt})");
    println!("  nonce after the cancellation: {next_nonce_value}");

    // From here on the cold key is not needed. The online side now holds both
    // signed messages, the action and the cancellation. Suppose it
    // decides the transfer should not go ahead. It relays the cancellation,
    // which needs no new signature.
    println!("\n== relayed the cancellation ==");
    let landed = send_transaction(&client, &relayer, &relay_cancellation, &[&relayer])?;
    println!("  landed:      {landed}");
    let advanced = fetch_nonce(&client, &nonce_account)?.nonce;
    println!("  nonce after: {advanced}");
    println!("  expected:    {next_nonce_value}");
    if advanced != next_nonce_value {
        bail!("the nonce did not advance to the value computed at signing time");
    }

    // Now relay the action. Its signature is still valid. But it names the
    // old nonce value, and the nonce account now holds a different one, so the
    // program rejects it. The RPC node sees this when it
    // simulates the transaction, and does not send it.
    println!("\n== relayed the action afterwards ==");
    let Err(error) = send_transaction(&client, &relayer, &relay_action, &[&relayer]) else {
        bail!("expected the relay to be rejected, but it landed");
    };
    let rejection = error
        .downcast_ref::<ClientError>()
        .and_then(ClientError::get_transaction_error);
    match rejection {
        Some(TransactionError::InstructionError(_, InstructionError::Custom(code)))
            if code == SignerError::NonceMismatch as u32 =>
        {
            println!("  rejected: custom program error {code:#x} (NonceMismatch)");
        }
        _ => return Err(error.context("expected NonceMismatch")),
    }
    let balance = client.get_balance(&recipient)?;
    println!("  recipient balance: {balance} lamports");
    if balance != 0 {
        bail!("the cancelled action moved funds");
    }
    Ok(())
}
