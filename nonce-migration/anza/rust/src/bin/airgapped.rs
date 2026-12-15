//! Signs on a machine that has no network connection.
//!
//! The work is split into three steps, each its own function:
//!   1. `prepare` runs online. It reads the nonce and builds the execution
//!      message, unsigned.
//!   2. `review_and_sign` runs on the cold machine. It is not given an RPC
//!      client, so it cannot make a network call. It receives the execution
//!      message as bytes, shows what the message would do, and signs those
//!      bytes.
//!   3. `relay` runs online. It packs the signature and the message into an
//!      `Execute` instruction and sends it.
//!
//! The cold machine signs exactly the bytes it decoded and displayed. So the
//! operator approves what is shown, and nothing else.
//!
//! Run with `just airgapped`.

use anyhow::{bail, Context, Result};
use psigner::cluster::{
    assert_programs_deployed, client, funded_keypair, send_transaction, transaction_size,
};
use psigner::spl_nonce::{create_nonce_account, fetch_nonce};
use solana_address::Address;
use solana_bincode::limited_deserialize;
use solana_keypair::Keypair;
use solana_message::{v1, VersionedMessage};
use solana_rpc_client::rpc_client::RpcClient;
use solana_signature::Signature;
use solana_signer::Signer;
use solana_system_interface::instruction::{self as system_instruction, SystemInstruction};
use spl_ed25519_programmatic_signer_interface::instruction::{AuthoritySignature, Instruction};
use spl_ed25519_programmatic_signer_interface::ID as PROGRAM;
use spl_programmatic_signer_core::instruction::execute;
use spl_programmatic_signer_core::message::execution_message;
use spl_programmatic_signer_core::pda::ProgrammaticSigner;

const AMOUNT: u64 = 10_000_000;

fn main() -> Result<()> {
    let client = client();
    assert_programs_deployed(&client)?;

    // Setup, done online by the relayer. The cold key's PDA is funded, and a
    // nonce account is created with the PDA as its authority. Neither step
    // needs the cold key to sign; only its public key is used.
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
    println!("== setup ==");
    println!("  authority:     {} (cold)", authority.pubkey());
    println!("  pda:           {pda} (holds the funds)");
    println!("  nonce account: {nonce_account}");

    println!("\n== online: prepare the execution message ==");
    let execution = prepare(
        &client,
        &authority.pubkey(),
        &nonce_account,
        &recipient,
        AMOUNT,
    )?;
    let bytes = execution.serialize();
    println!(
        "  to the cold machine: the execution message, {} bytes",
        bytes.len()
    );

    println!("\n== offline: review and sign ==");
    let signature = review_and_sign(&authority, &bytes)?;
    println!("  to the online machine: the signature, 64 bytes");

    println!("\n== online: relay ==");
    let landed = relay(
        &client,
        &relayer,
        &execution,
        &authority.pubkey(),
        signature,
    )?;
    println!("  landed: {landed}");

    println!("\n== read back ==");
    let balance = client.get_balance(&recipient)?;
    println!("  recipient balance: {balance} lamports");
    if balance != AMOUNT {
        bail!("expected the recipient to hold {AMOUNT} lamports");
    }
    Ok(())
}

/// Step 1, online. Reads the nonce and builds the execution message for a
/// transfer of `amount` to `recipient`. Nothing is signed here; only the cold
/// key's address is needed.
fn prepare(
    client: &RpcClient,
    authority: &Address,
    nonce_account: &Address,
    recipient: &Address,
    amount: u64,
) -> Result<v1::Message> {
    let pda = ProgrammaticSigner::derive_address(&PROGRAM, authority);
    let nonce = fetch_nonce(client, nonce_account)?.nonce;
    let transfer = system_instruction::transfer(&pda, recipient, amount);
    Ok(execution_message(
        &PROGRAM,
        nonce_account,
        &pda,
        nonce,
        &[transfer],
        &[*authority],
    )?)
}

/// Step 2, on the cold machine. It has no RPC client, so it cannot reach the
/// network.
///
/// It receives the execution message as bytes. It decodes them down to the
/// action, and prints what it finds. Then it signs the same bytes with the
/// cold key.
fn review_and_sign(authority: &Keypair, execution_bytes: &[u8]) -> Result<Signature> {
    let VersionedMessage::V1(execution) =
        wincode::deserialize_exact(execution_bytes).context("not a message")?
    else {
        bail!("the execution message must be v1");
    };
    execution.validate()?;
    // `Execute` carries no transaction config, so the program rebuilds the
    // message without one. A config here would be signed but never applied.
    if execution.config != v1::TransactionConfig::default() {
        bail!("an execution message has no transaction config");
    }
    let signers = &execution.account_keys[..usize::from(execution.header.num_required_signatures)];
    println!("  signers:       {signers:?}");

    // The first instruction is the ConsumeNonce marker. It is decoded as a
    // programmatic signer instruction below, so first check that it is
    // addressed to that program. The same bytes sent to another program would
    // mean something else.
    let [consume_nonce, action] = execution.instructions.as_slice() else {
        bail!("expected ConsumeNonce and exactly one instruction in the action");
    };
    let program = execution.account_keys[usize::from(consume_nonce.program_id_index)];
    if program != PROGRAM {
        bail!("the first instruction is not for the programmatic signer program");
    }
    let (Ok(Instruction::ConsumeNonce), [_, nonce_account]) = (
        Instruction::try_from_bytes(&consume_nonce.data),
        consume_nonce.accounts.as_slice(),
    ) else {
        bail!("the first instruction is not ConsumeNonce with its two accounts");
    };
    // ConsumeNonce names the nonce authority and the nonce account. The
    // message's lifetime specifier is the nonce value it consumes.
    println!(
        "  nonce account: {}",
        execution.account_keys[usize::from(*nonce_account)]
    );
    println!("  nonce:         {}", execution.lifetime_specifier);

    // The rest is the action. This example expects one System transfer and
    // refuses to sign anything else.
    let program = execution.account_keys[usize::from(action.program_id_index)];
    if program != solana_system_interface::program::ID {
        bail!("the action is not for the System program");
    }
    let Ok(SystemInstruction::Transfer { lamports }) =
        limited_deserialize::<SystemInstruction>(&action.data, 1_232)
    else {
        bail!("the action is not a System transfer");
    };
    let source = execution.account_keys[usize::from(action.accounts[0])];
    let recipient = execution.account_keys[usize::from(action.accounts[1])];
    println!("  action:        transfer {lamports} lamports from {source} to {recipient}");

    // Sign the bytes that were just decoded and shown.
    Ok(authority.sign_message(execution_bytes))
}

/// Step 3, online. Packs the cold key's signature and the execution message
/// into an Execute instruction, and sends it. The signature goes in with the
/// index of `authority` among the message's signers. Any funded key can relay.
/// It cannot change the message, because the signature is over its bytes.
fn relay(
    client: &RpcClient,
    relayer: &Keypair,
    execution: &v1::Message,
    authority: &Address,
    signature: Signature,
) -> Result<Signature> {
    let signers = &execution.account_keys[..usize::from(execution.header.num_required_signatures)];
    let account_index = signers
        .iter()
        .position(|signer| signer == authority)
        .context("the authority is not a signer of the execution message")?;
    let relay = [execute(
        &PROGRAM,
        vec![AuthoritySignature {
            account_index: u8::try_from(account_index)?,
            signature,
        }],
        vec![],
        execution,
    )];
    println!(
        "  Execute instruction: {} bytes of data",
        relay[0].data.len()
    );
    println!(
        "  relay transaction:   {} bytes",
        transaction_size(&relayer.pubkey(), &relay)?
    );
    send_transaction(client, relayer, &relay, &[relayer])
}
