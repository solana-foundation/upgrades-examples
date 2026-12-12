/**
 * Creating programmatic signer nonce accounts, and computing their next value.
 *
 * A nonce account belongs to the programmatic signer program, not the System
 * program. It stores a value, an authority, and the slot it was initialized
 * in. `Execute` consumes the value named by the execution message's
 * `ConsumeNonce` marker on behalf of the authority, which for these examples
 * is the programmatic signer PDA.
 */

import { ED25519_PROGRAMMATIC_SIGNER_PROGRAM_ADDRESS, getNonceSize } from '@solana-program/ed25519-programmatic-signer';
import {
    type Address,
    generateKeyPairSigner,
    getAddressEncoder,
    getBase58Decoder,
    getUtf8Encoder,
    type ReadonlyUint8Array,
} from '@solana/kit';

import type { Client } from './cluster';

/** The domain tag the program hashes into every value that follows an `Execute`. */
const NONCE_EXECUTE_TAG = 'spl-programmatic-signer::nonce::execute::v1';

/**
 * Creates and initializes a nonce account for `authority`, paid for by the
 * client's payer. The JavaScript client has no helper for this.
 *
 * Creation and initialization travel in one transaction so nothing can claim
 * the funded, uninitialized account in between. The authority does not sign;
 * it is only stored.
 */
export async function createNonceAccount(client: Client, authority: Address): Promise<Address> {
    const nonceAccount = await generateKeyPairSigner();
    await client.sendTransaction([
        client.system.instructions.createAccount({
            lamports: await client.getMinimumBalance(getNonceSize()),
            newAccount: nonceAccount,
            programAddress: ED25519_PROGRAMMATIC_SIGNER_PROGRAM_ADDRESS,
            space: getNonceSize(),
        }),
        client.ed25519ProgrammaticSigner.instructions.initializeNonce({
            authority,
            nonceAccount: nonceAccount.address,
        }),
    ]);
    return nonceAccount.address;
}

/**
 * The value `nonceAccount` will hold after `Execute` runs `executionMessage`
 * over `currentNonce`. The JavaScript client has no helper for this.
 *
 * A System nonce advances to an unpredictable future blockhash. This nonce
 * advances to a hash of its current value and the message that ran, so the
 * signer knows the successor before anything is sent. That is what lets a
 * chain of actions be signed up front, each valid only after the one before.
 *
 * Mirrors `Nonce::derive_execute_nonce` in core: the message hash is the
 * SHA-256 of the execution message's wire bytes, version prefix included.
 */
export async function nextNonce(
    nonceAccount: Address,
    currentNonce: Address,
    executionMessage: ReadonlyUint8Array,
): Promise<Address> {
    const addressEncoder = getAddressEncoder();
    const next = await sha256(
        getUtf8Encoder().encode(NONCE_EXECUTE_TAG),
        addressEncoder.encode(ED25519_PROGRAMMATIC_SIGNER_PROGRAM_ADDRESS),
        addressEncoder.encode(nonceAccount),
        addressEncoder.encode(currentNonce),
        await sha256(executionMessage),
    );
    return getBase58Decoder().decode(next) as Address;
}

async function sha256(...parts: ReadonlyUint8Array[]): Promise<Uint8Array> {
    const length = parts.reduce((total, part) => total + part.length, 0);
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
    }
    return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}
