/**
 * Cancels an action that the cold key has already signed.
 *
 * A signature cannot be taken back. But every action uses one nonce value,
 * and a nonce value can be used only once. So an action is cancelled by
 * getting something else to use its nonce value first.
 *
 * Here the cold key signs a transfer. In the same session it also signs a
 * cancellation: a second execution message for the same nonce value, with no
 * action and a random salt. The cancellation is relayed first. It does
 * nothing except advance the nonce. When the transfer is relayed afterwards
 * it is rejected, and no funds move.
 *
 * Run with `just ts-cancel`.
 */

import {
    ED25519_PROGRAMMATIC_SIGNER_ERROR__NONCE_MISMATCH,
    findProgrammaticSignerPda,
    isEd25519ProgrammaticSignerError,
} from '@solana-program/ed25519-programmatic-signer';
import { getTransferSolInstruction } from '@solana-program/system';
import {
    createNoopSigner,
    generateKeyPairSigner,
    getTransactionSize,
    isSolanaError,
    lamports,
    signBytes,
    SOLANA_ERROR__FAILED_TO_SEND_TRANSACTION,
    unwrapSimulationError,
} from '@solana/kit';

import { assertProgramsDeployed, createFundedClient } from './lib/cluster';
import { cancellationMessage, executeInput, executionMessage } from './lib/signer';
import { createNonceAccount, nextNonce } from './lib/spl-nonce';

const AMOUNT = 10_000_000n;

const relayer = await createFundedClient(2_000_000_000n);
await assertProgramsDeployed(relayer.rpc);
const recipient = (await generateKeyPairSigner()).address;
const authority = await generateKeyPairSigner();
const [pda] = await findProgrammaticSignerPda({ authority: authority.address });
await relayer.system.instructions
    .transferSol({ amount: lamports(1_000_000_000n), destination: pda, source: relayer.payer })
    .sendTransaction();
const nonceAccount = await createNonceAccount(relayer, pda);
const fetchNonce = async () => (await relayer.ed25519ProgrammaticSigner.accounts.nonce.fetch(nonceAccount)).data.nonce;
const nonce = await fetchNonce();

console.log('== setup ==');
console.log(`  authority:     ${authority.address} (cold)`);
console.log(`  pda:           ${pda} (holds the funds)`);
console.log(`  nonce account: ${nonceAccount}`);
console.log(`  nonce:         ${nonce}`);

// The cold key signs two execution messages in one session. Both use the
// same nonce value. Only one of them can ever land: whichever lands first
// advances the nonce, and the other then names a value that is gone.
console.log('\n== signing on the cold side ==');
const sameNonce = { additionalSigners: [authority.address], expectedNonce: nonce, nonceAccount, nonceAuthority: pda };
// The action is an ordinary transfer out of the PDA.
const action = executionMessage({
    ...sameNonce,
    instructions: [
        getTransferSolInstruction({ amount: AMOUNT, destination: recipient, source: createNoopSigner(pda) }),
    ],
});
const actionSignature = await signBytes(authority.keyPair.privateKey, action);
// The cancellation: no action, and 32 random bytes as an extra read-only
// account. Relaying it only advances the nonce. The salt means the value it
// advances to cannot be worked out before the cancellation is signed.
const cancellation = cancellationMessage(sameNonce, crypto.getRandomValues(new Uint8Array(32)));
const cancellationSignature = await signBytes(authority.keyPair.privateKey, cancellation);
const nextNonceValue = await nextNonce(nonceAccount, nonce, cancellation);
console.log(`  action:       transfer ${AMOUNT} lamports from the PDA, ${action.length} bytes`);
console.log(`  cancellation: no action, only advances the nonce, ${cancellation.length} bytes`);
console.log(`  nonce after the cancellation: ${nextNonceValue}`);

// From here on the cold key is not needed. The online side now holds both
// signed messages, the action and the cancellation. Suppose it decides the
// transfer should not go ahead. It relays the cancellation, which needs no
// new signature.
console.log('\n== relayed the cancellation ==');
const { context: relay } = await relayer.sendTransaction(
    relayer.ed25519ProgrammaticSigner.instructions.execute(
        executeInput(cancellation, new Map([[authority.address, cancellationSignature]])),
    ),
);
console.log(`  relay transaction: ${getTransactionSize(relay.transaction)} bytes`);
console.log(`  landed:            ${relay.signature}`);
const fetched = await relayer.rpc
    .getTransaction(relay.signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 1 })
    .send();
console.log(`  compute units:     ${fetched?.meta?.computeUnitsConsumed}`);
const advanced = await fetchNonce();
console.log(`  nonce after:       ${advanced}`);
console.log(`  expected:          ${nextNonceValue}`);
if (advanced !== nextNonceValue) {
    throw new Error('the nonce did not advance to the value computed at signing time');
}

// Now relay the action. Its signature is still valid. But it names the old
// nonce value, and the nonce account now holds a different one, so the
// program rejects it. The RPC node sees this when it simulates the
// transaction, and does not send it.
console.log('\n== relayed the action afterwards ==');
const execute = relayer.ed25519ProgrammaticSigner.instructions.execute(
    executeInput(action, new Map([[authority.address, actionSignature]])),
);
try {
    await execute.sendTransaction();
    throw new Error('expected the relay to be rejected, but it landed');
} catch (error) {
    // The client simulates before sending, so the rejection arrives wrapped
    // in a simulation error.
    const cause = isSolanaError(error, SOLANA_ERROR__FAILED_TO_SEND_TRANSACTION)
        ? unwrapSimulationError(error.cause)
        : error;
    if (
        !isEd25519ProgrammaticSignerError(
            cause,
            { instructions: [execute] },
            ED25519_PROGRAMMATIC_SIGNER_ERROR__NONCE_MISMATCH,
        )
    ) {
        throw new Error('expected NonceMismatch', { cause: error });
    }
    console.log(`  rejected: ${cause.message} (NonceMismatch)`);
}
const { value: balance } = await relayer.rpc.getBalance(recipient, { commitment: 'confirmed' }).send();
console.log(`  recipient balance: ${balance} lamports`);
if (balance !== 0n) {
    throw new Error('the cancelled action moved funds');
}
