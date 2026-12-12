//! Offline tests: the execution message, the next nonce, the `Execute`
//! instruction, and a cancellation, for one fixed set of inputs.
//!
//! The expected values are shared with `ts/kit/test/wire.test.ts`, so the
//! TypeScript helpers that stand in for missing client functions are checked
//! against what the Anza crates produce.

use base64::prelude::{Engine, BASE64_STANDARD};
use psigner::spl_nonce::next_nonce;
use solana_address::Address;
use solana_hash::Hash;
use solana_keypair::Keypair;
use solana_message::v1;
use solana_signer::Signer;
use solana_system_interface::instruction as system_instruction;
use spl_ed25519_programmatic_signer_interface::signing::{
    sign_and_execute, sign_execution_message,
};
use spl_ed25519_programmatic_signer_interface::ID as PROGRAM;
use spl_programmatic_signer_core::message::{cancellation_message, execution_message};
use spl_programmatic_signer_core::pda::ProgrammaticSigner;

/// Fixed inputs. The authority's secret key is 32 bytes of 7, which kit's
/// `createKeyPairFromPrivateKeyBytes` turns into the same public key.
const AUTHORITY_SEED: [u8; 32] = [7; 32];
const AUTHORITY: &str = "GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB";
const PDA: &str = "4GkQbQq77hFWee86D63zjF66pQnNHUMRVgZoAZHfN57S";
const RECIPIENT: Address = Address::new_from_array([2; 32]);
const NONCE_ACCOUNT: Address = Address::new_from_array([3; 32]);
const NONCE: Hash = Hash::new_from_array([4; 32]);
const AMOUNT: u64 = 10_000_000;
/// A second authority, whose secret key is 32 bytes of 8.
const SECOND_AUTHORITY_SEED: [u8; 32] = [8; 32];
/// The salt of the cancellation.
const SALT: Hash = Hash::new_from_array([5; 32]);

/// Expected outputs for the inputs above.
const EXPECTED_EXECUTION_MESSAGE: &str = "gQIBAgAAAAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAIGMJvaZf4esD/zpF1tAbCj9he5erEZY1sbSEnFNlx21i3qSmxj4pxSCr71UHsTLsX5lUd2rr6+e5JCHuppFEbSLAMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgLKYgypnuvk/dELCmv3VXGwEzc8EMwEARErkvjSlmU9FAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAIBAAUCDAAAAgQAAwIAAACAlpgAAAAAAA==";
const EXPECTED_NEXT_NONCE: &str = "CaHgEgD37pvJjcCNFPLbtZNUycZLnbCkYvSJDiEaZV9N";
const EXPECTED_EXECUTE_DATA: &str = "AwEBfTIYB2OWUgniUPe9sS+n3rAEAW47CGgCIOgqu4yZrIiq2NL3feCGdTLLJcw2FxZQHZU4220FYs3+RfY0Uu7cDwACAQIEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAIEAgACAQQFAgADDAIAAACAlpgAAAAAAA==";
const EXPECTED_TWO_AUTHORITY_MESSAGE: &str = "gQMCAgAAAAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAIHMJvaZf4esD/zpF1tAbCj9he5erEZY1sbSEnFNlx21i3qSmxj4pxSCr71UHsTLsX5lUd2rr6+e5JCHuppFEbSLBOY9ixtGkV8UbpqS189vS9p/KkyFiGNyJl+QWvRfZPKAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMCAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAspiDKme6+T90QsKa/dVcbATNzwQzAQBESuS+NKWZT0UAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFAgEABgIMAAADBAAEAgAAAICWmAAAAAAA";
const EXPECTED_CANCELLATION_MESSAGE: &str = "gQIBAgAAAAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAEFMJvaZf4esD/zpF1tAbCj9he5erEZY1sbSEnFNlx21i3qSmxj4pxSCr71UHsTLsX5lUd2rr6+e5JCHuppFEbSLAMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDymIMqZ7r5P3RCwpr91VxsBM3PBDMBAERK5L40pZlPRQFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQMCAQAAAgQ=";

/// The authority, its PDA, and the execution message of a transfer out of the
/// PDA, with `additional_signers` as the cold keys.
fn fixture(additional_signers: &[Address]) -> (Keypair, Address, v1::Message) {
    let authority = Keypair::new_from_array(AUTHORITY_SEED);
    let pda = ProgrammaticSigner::derive_address(&PROGRAM, &authority.pubkey());
    let transfer = system_instruction::transfer(&pda, &RECIPIENT, AMOUNT);
    let execution = execution_message(
        &PROGRAM,
        &NONCE_ACCOUNT,
        &pda,
        NONCE,
        &[transfer],
        additional_signers,
    )
    .unwrap();
    (authority, pda, execution)
}

fn authority() -> Address {
    Keypair::new_from_array(AUTHORITY_SEED).pubkey()
}

#[test]
fn authority_and_pda_match_the_shared_fixture() {
    let (authority, pda, _) = fixture(&[authority()]);
    assert_eq!(authority.pubkey().to_string(), AUTHORITY);
    assert_eq!(pda.to_string(), PDA);
}

#[test]
fn execution_message_matches_the_shared_fixture() {
    let (_, pda, execution) = fixture(&[authority()]);
    assert_eq!(
        BASE64_STANDARD.encode(execution.serialize()),
        EXPECTED_EXECUTION_MESSAGE
    );
    assert_eq!(execution.serialize().len(), 259);
    assert_eq!(
        execution.account_keys,
        [
            pda,
            authority(),
            NONCE_ACCOUNT,
            RECIPIENT,
            PROGRAM,
            solana_system_interface::program::ID,
        ]
    );
}

#[test]
fn next_nonce_is_known_from_the_execution_message() {
    let (_, _, execution) = fixture(&[authority()]);
    assert_eq!(
        next_nonce(&NONCE_ACCOUNT, &execution).to_string(),
        EXPECTED_NEXT_NONCE
    );
}

#[test]
fn execute_instruction_from_the_interface_crate() {
    let (authority, _, execution) = fixture(&[authority()]);
    let execute = sign_and_execute(&execution, &[&authority]).unwrap();
    assert_eq!(execute.program_id, PROGRAM);
    assert_eq!(execute.accounts.len(), 6);
    assert_eq!(execute.data.len(), 127);
    assert_eq!(BASE64_STANDARD.encode(&execute.data), EXPECTED_EXECUTE_DATA);
}

#[test]
fn execution_message_for_two_authorities() {
    let second = Keypair::new_from_array(SECOND_AUTHORITY_SEED);
    let (authority, _, execution) = fixture(&[authority(), second.pubkey()]);
    assert_eq!(
        BASE64_STANDARD.encode(execution.serialize()),
        EXPECTED_TWO_AUTHORITY_MESSAGE
    );
    let signatures = sign_execution_message(&execution, &[&authority, &second]).unwrap();
    let indexes: Vec<u8> = signatures.iter().map(|s| s.account_index).collect();
    assert_eq!(indexes, [1, 2]);
}

#[test]
fn cancellation_message_from_the_core_crate() {
    let (_, pda, _) = fixture(&[authority()]);
    let cancellation =
        cancellation_message(&PROGRAM, &NONCE_ACCOUNT, &pda, NONCE, SALT, &[authority()]).unwrap();
    assert_eq!(
        BASE64_STANDARD.encode(cancellation.serialize()),
        EXPECTED_CANCELLATION_MESSAGE
    );
}
