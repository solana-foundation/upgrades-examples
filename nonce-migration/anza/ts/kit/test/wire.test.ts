/**
 * Offline tests: the TypeScript helpers that stand in for missing client
 * functions, against what the Rust crates produce for the same inputs.
 * `rust/tests/wire.rs` asserts the same expected values on the Rust side.
 */

import { findProgrammaticSignerPda, getExecuteInstruction } from '@solana-program/ed25519-programmatic-signer';
import { getTransferSolInstruction } from '@solana-program/system';
import {
    type Address,
    createKeyPairFromPrivateKeyBytes,
    createNoopSigner,
    getAddressFromPublicKey,
    getBase64Decoder,
    getCompiledTransactionMessageDecoder,
    getCompiledTransactionMessageEncoder,
    getTransactionConfigMask,
    getTransactionConfigValues,
    type ReadonlyUint8Array,
    signBytes,
} from '@solana/kit';
import { describe, expect, it } from 'vitest';

import { cancellationMessage, executeInput, executionMessage } from '../src/lib/signer';
import { nextNonce } from '../src/lib/spl-nonce';

// Fixed inputs: each secret key is 32 bytes of the number in its name, and
// each address 32 bytes of the number in its comment.
const AUTHORITY_SEED = new Uint8Array(32).fill(7);
const SECOND_AUTHORITY_SEED = new Uint8Array(32).fill(8);
const RECIPIENT = '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR' as Address; // 2
const NONCE_ACCOUNT = 'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8' as Address; // 3
const NONCE = 'GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq' as Address; // 4
const SALT = new Uint8Array(32).fill(5);
const AMOUNT = 10_000_000n;

// What the Rust crates produce for them.
const EXPECTED_AUTHORITY = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB';
const EXPECTED_PDA = '4GkQbQq77hFWee86D63zjF66pQnNHUMRVgZoAZHfN57S';
const EXPECTED_EXECUTION_MESSAGE =
    'gQIBAgAAAAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAIGMJvaZf4esD/zpF1tAbCj9he5erEZY1sbSEnFNlx21i3qSmxj4pxSCr71UHsTLsX5lUd2rr6+e5JCHuppFEbSLAMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgLKYgypnuvk/dELCmv3VXGwEzc8EMwEARErkvjSlmU9FAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAIBAAUCDAAAAgQAAwIAAACAlpgAAAAAAA==';
const EXPECTED_NEXT_NONCE = 'CaHgEgD37pvJjcCNFPLbtZNUycZLnbCkYvSJDiEaZV9N';
const EXPECTED_EXECUTE_DATA =
    'AwEBfTIYB2OWUgniUPe9sS+n3rAEAW47CGgCIOgqu4yZrIiq2NL3feCGdTLLJcw2FxZQHZU4220FYs3+RfY0Uu7cDwACAQIEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAIEAgACAQQFAgADDAIAAACAlpgAAAAAAA==';
const EXPECTED_TWO_AUTHORITY_MESSAGE =
    'gQMCAgAAAAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAIHMJvaZf4esD/zpF1tAbCj9he5erEZY1sbSEnFNlx21i3qSmxj4pxSCr71UHsTLsX5lUd2rr6+e5JCHuppFEbSLBOY9ixtGkV8UbpqS189vS9p/KkyFiGNyJl+QWvRfZPKAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMCAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAspiDKme6+T90QsKa/dVcbATNzwQzAQBESuS+NKWZT0UAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFAgEABgIMAAADBAAEAgAAAICWmAAAAAAA';
const EXPECTED_CANCELLATION_MESSAGE =
    'gQIBAgAAAAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAEFMJvaZf4esD/zpF1tAbCj9he5erEZY1sbSEnFNlx21i3qSmxj4pxSCr71UHsTLsX5lUd2rr6+e5JCHuppFEbSLAMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDymIMqZ7r5P3RCwpr91VxsBM3PBDMBAERK5L40pZlPRQFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQMCAQAAAgQ=';

const base64 = (bytes: ReadonlyUint8Array) => getBase64Decoder().decode(bytes);

async function fixture() {
    const keyPair = await createKeyPairFromPrivateKeyBytes(AUTHORITY_SEED);
    const authority = await getAddressFromPublicKey(keyPair.publicKey);
    const secondKeyPair = await createKeyPairFromPrivateKeyBytes(SECOND_AUTHORITY_SEED);
    const second = await getAddressFromPublicKey(secondKeyPair.publicKey);
    const [pda] = await findProgrammaticSignerPda({ authority });
    const input = {
        additionalSigners: [authority],
        expectedNonce: NONCE,
        instructions: [
            getTransferSolInstruction({ amount: AMOUNT, destination: RECIPIENT, source: createNoopSigner(pda) }),
        ],
        nonceAccount: NONCE_ACCOUNT,
        nonceAuthority: pda,
    };
    return { authority, input, keyPair, pda, second, secondKeyPair };
}

describe('against the Rust crates', () => {
    it('derives the same authority and PDA', async () => {
        const { authority, pda } = await fixture();
        expect(authority).toBe(EXPECTED_AUTHORITY);
        expect(pda).toBe(EXPECTED_PDA);
    });

    it('builds the same execution message', async () => {
        const { input } = await fixture();
        expect(base64(executionMessage(input))).toBe(EXPECTED_EXECUTION_MESSAGE);
    });

    it('computes the same next nonce', async () => {
        const { input } = await fixture();
        expect(await nextNonce(NONCE_ACCOUNT, NONCE, executionMessage(input))).toBe(EXPECTED_NEXT_NONCE);
    });

    it('builds the same Execute instruction', async () => {
        const { authority, input, keyPair } = await fixture();
        const message = executionMessage(input);
        const signature = await signBytes(keyPair.privateKey, message);
        const execute = getExecuteInstruction(executeInput(message, new Map([[authority, signature]])));
        expect(base64(execute.data)).toBe(EXPECTED_EXECUTE_DATA);
        expect(execute.accounts).toHaveLength(6);
    });

    it('builds the same execution message for two authorities, with signatures at indexes 1 and 2', async () => {
        const { authority, input, keyPair, second, secondKeyPair } = await fixture();
        const message = executionMessage({ ...input, additionalSigners: [authority, second] });
        expect(base64(message)).toBe(EXPECTED_TWO_AUTHORITY_MESSAGE);
        // Collected second authority first; `Execute` carries them in index order.
        const { signatures } = executeInput(
            message,
            new Map([
                [second, await signBytes(secondKeyPair.privateKey, message)],
                [authority, await signBytes(keyPair.privateKey, message)],
            ]),
        );
        expect(signatures.map(({ accountIndex }) => accountIndex)).toEqual([1, 2]);
    });

    it('rejects an execution message that carries a transaction config', async () => {
        const { authority, input, keyPair } = await fixture();
        const config = { computeUnitLimit: 200_000 };
        const decoded = getCompiledTransactionMessageDecoder().decode(executionMessage(input));
        if (decoded.version !== 1) {
            throw new Error('expected a v1 message');
        }
        const message = getCompiledTransactionMessageEncoder().encode({
            ...decoded,
            configMask: getTransactionConfigMask(config),
            configValues: getTransactionConfigValues(config),
        });
        const signature = await signBytes(keyPair.privateKey, message);
        expect(() => executeInput(message, new Map([[authority, signature]]))).toThrow('no transaction config');
    });

    it('builds the same cancellation message', async () => {
        const { input } = await fixture();
        expect(base64(cancellationMessage(input, SALT))).toBe(EXPECTED_CANCELLATION_MESSAGE);
    });
});
