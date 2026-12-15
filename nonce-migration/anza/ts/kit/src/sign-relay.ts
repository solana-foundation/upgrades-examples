/**
 * Signs a SOL transfer with a cold key that never goes online, then relays it
 * after the blockhash that was current at signing time has expired.
 *
 * The same transfer is sent twice. First as a System durable nonce
 * transaction, the flow being replaced. Then through the programmatic signer:
 * the cold key signs an execution message, a hot relayer puts the message and
 * the signature in an `Execute` instruction in a transaction with a fresh
 * blockhash, and the PDA that acts for the cold key pays. Afterwards the nonce
 * has advanced to the value computed at signing time, and relaying the same
 * message again is rejected.
 *
 * Run with `just ts-sign-relay`.
 */

import {
    ED25519_PROGRAMMATIC_SIGNER_ERROR__INVALID_SIGNATURE,
    ED25519_PROGRAMMATIC_SIGNER_ERROR__NONCE_MISMATCH,
    type Ed25519ProgrammaticSignerError,
    findProgrammaticSignerPda,
    isEd25519ProgrammaticSignerError,
} from '@solana-program/ed25519-programmatic-signer';
import { getTransferSolInstruction } from '@solana-program/system';
import {
    createNoopSigner,
    generateKeyPairSigner,
    getBase58Decoder,
    getCompiledTransactionMessageDecoder,
    getSignatureFromTransaction,
    getTransactionSize,
    isSolanaError,
    lamports,
    type ReadonlyUint8Array,
    sendAndConfirmDurableNonceTransactionFactory,
    signBytes,
    SOLANA_ERROR__FAILED_TO_SEND_TRANSACTION,
    unwrapSimulationError,
} from '@solana/kit';

import { assertProgramsDeployed, createFundedClient, waitForBlockhashExpiry } from './lib/cluster';
import { createDurableNonceAccount, signDurableNonceTransfer } from './lib/durable-nonce';
import { executeInput, executionMessage } from './lib/signer';
import { createNonceAccount, nextNonce } from './lib/spl-nonce';
const AMOUNT = 10_000_000n;

const relayer = await createFundedClient(2_000_000_000n);
await assertProgramsDeployed(relayer.rpc);
const recipient = (await generateKeyPairSigner()).address;

// The flow being replaced. The cold key holds the funds and pays the fee, so
// it has to be funded, and it signs a whole transaction.
console.log('== before: a System durable nonce transaction ==');
const coldClient = await createFundedClient(1_000_000_000n);
const cold = coldClient.payer;
const durableNonceAccount = await createDurableNonceAccount(coldClient);
const fetchDurableNonce = async () =>
    (await coldClient.system.accounts.nonce.fetch(durableNonceAccount)).data.blockhash;
const durableNonce = await fetchDurableNonce();
const durable = await signDurableNonceTransfer(cold, durableNonceAccount, durableNonce, recipient, AMOUNT);
console.log(`  nonce account: ${durableNonceAccount}`);
console.log(`  nonce:         ${durableNonce}`);
console.log(`  signed by:     ${JSON.stringify(Object.keys(durable.signatures))} (the cold key, which also pays)`);
console.log(`  size:          ${getTransactionSize(durable)} bytes`);
await sendAndConfirmDurableNonceTransactionFactory(coldClient)(durable, { commitment: 'confirmed' });
console.log(`  landed:        ${getSignatureFromTransaction(durable)}`);
console.log(`  nonce after:   ${await fetchDurableNonce()} (a future blockhash; not knowable at signing time)`);

// The replacement. The cold key is never funded. A PDA derived from it holds
// the funds instead. The cold key signs one v1 transaction message, the
// execution message. That message is not sent on its own. A relayer submits
// it inside an `Execute` instruction.
console.log('\n== after: the programmatic signer ==');
const authority = await generateKeyPairSigner();
const [pda] = await findProgrammaticSignerPda({ authority: authority.address });
console.log(`  authority: ${authority.address} (cold; holds nothing, signs one execution message)`);
console.log(`  pda:       ${pda} (holds the funds; nothing to create)`);

// Fund the PDA. It is a plain System-owned address, so this is an ordinary
// transfer; in a migration it is where the cold key's SOL moves to.
await relayer.system.instructions
    .transferSol({ amount: lamports(1_000_000_000n), destination: pda, source: relayer.payer })
    .sendTransaction();

// One nonce account per action in flight. The relayer pays the rent; the PDA
// is the authority, so only a message the cold key signed can consume it.
const nonceAccount = await createNonceAccount(relayer, pda);
const { nonce } = (await relayer.ed25519ProgrammaticSigner.accounts.nonce.fetch(nonceAccount)).data;
console.log(`  nonce account: ${nonceAccount}`);
console.log(`  nonce:         ${nonce}`);

// The cold side. Nothing below needs an RPC: the execution message and the
// signature can be produced air-gapped once the nonce value is known.
console.log('\n== signing on the cold side ==');
// The action is an ordinary System transfer out of the PDA. The source is the
// PDA, which has no key, so use a noop signer. The cold key is named as an
// additional signer: no instruction lists it, but its signature is what lets
// the PDA sign.
const transferMessage = (amount: bigint) =>
    executionMessage({
        additionalSigners: [authority.address],
        expectedNonce: nonce,
        instructions: [getTransferSolInstruction({ amount, destination: recipient, source: createNoopSigner(pda) })],
        nonceAccount,
        nonceAuthority: pda,
    });
const message = transferMessage(AMOUNT);
const signature = await signBytes(authority.keyPair.privateKey, message);
const nextNonceValue = await nextNonce(nonceAccount, nonce, message);
const decoded = getCompiledTransactionMessageDecoder().decode(message);
if (decoded.version !== 1) {
    throw new Error('the execution message must be v1');
}
console.log(`  execution message: ${message.length} bytes, 2 instructions (ConsumeNonce, the transfer)`);
console.log(
    `  signers:           ${JSON.stringify(decoded.staticAccounts.slice(0, decoded.header.numSignerAccounts))}`,
);
console.log(`  signature:         ${getBase58Decoder().decode(signature)}`);
console.log(`  next nonce:        ${nextNonceValue} (known before anything is sent)`);

// A transaction signed now would expire with this blockhash. The execution
// message does not use a blockhash as its lifetime, so it does not.
const { value: blockhashAtSigning } = await relayer.rpc.getLatestBlockhash().send();
if (process.env.PSIGNER_SKIP_EXPIRY) {
    console.log(`\n== skipping the wait for blockhash ${blockhashAtSigning.blockhash} to expire ==`);
} else {
    console.log(`\n== waiting for blockhash ${blockhashAtSigning.blockhash} to expire (150 slots) ==`);
    await waitForBlockhashExpiry(relayer.rpc, blockhashAtSigning.blockhash);
    console.log('  expired; a transaction signed alongside the message would now be dropped');
}

// An edited payment. A relayer that swaps in a larger amount still holds only
// the signature over the original, so the program refuses it.
console.log('\n== relayed with the amount edited ==');
await expectRejected(
    transferMessage(2n * AMOUNT),
    ED25519_PROGRAMMATIC_SIGNER_ERROR__INVALID_SIGNATURE,
    'InvalidSignature',
);

// The hot side. Any funded key can relay. It cannot modify the execution
// message, because the cold key has signed it. The client wraps the Execute
// instruction in a v1 transaction with a fresh blockhash, measures its
// resource limits by simulation, signs, and sends.
console.log('\n== relayed ==');
const execute = relayer.ed25519ProgrammaticSigner.instructions.execute(
    executeInput(message, new Map([[authority.address, signature]])),
);
const { context: relay } = await relayer.sendTransaction(execute);
const relaySigners = Object.keys(relay.transaction.signatures);
if (relaySigners.includes(authority.address)) {
    throw new Error('the authority must not sign the relay transaction');
}
console.log(
    `  relay transaction: ${getTransactionSize(relay.transaction)} bytes, v1, signed by ${JSON.stringify(relaySigners)} (the relayer)`,
);
console.log(`  landed:            ${relay.signature}`);
const fetched = await relayer.rpc
    .getTransaction(relay.signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 1 })
    .send();
console.log(`  compute units:     ${fetched?.meta?.computeUnitsConsumed}`);

console.log('\n== read back ==');
const { value: balance } = await relayer.rpc.getBalance(recipient, { commitment: 'confirmed' }).send();
console.log(`  recipient balance: ${balance} lamports (both transfers)`);
if (balance !== 2n * AMOUNT) {
    throw new Error(`expected the recipient to hold ${2n * AMOUNT} lamports`);
}
const { nonce: advanced } = (await relayer.ed25519ProgrammaticSigner.accounts.nonce.fetch(nonceAccount)).data;
console.log(`  nonce after:       ${advanced}`);
console.log(`  expected:          ${nextNonceValue}`);
if (advanced !== nextNonceValue) {
    throw new Error('the nonce did not advance to the value computed at signing time');
}

// The nonce value the message names is gone, so the program refuses it.
console.log('\n== relayed again ==');
await expectRejected(message, ED25519_PROGRAMMATIC_SIGNER_ERROR__NONCE_MISMATCH, 'NonceMismatch');

/**
 * Relays `message` with the cold key's signature and throws unless the
 * programmatic signer program rejects it with `code`. The client simulates
 * before sending, so the rejection arrives wrapped in a simulation error.
 */
async function expectRejected(message: ReadonlyUint8Array, code: Ed25519ProgrammaticSignerError, name: string) {
    const execute = relayer.ed25519ProgrammaticSigner.instructions.execute(
        executeInput(message, new Map([[authority.address, signature]])),
    );
    try {
        await execute.sendTransaction();
    } catch (error) {
        const cause = isSolanaError(error, SOLANA_ERROR__FAILED_TO_SEND_TRANSACTION)
            ? unwrapSimulationError(error.cause)
            : error;
        if (!isEd25519ProgrammaticSignerError(cause, { instructions: [execute] }, code)) {
            throw new Error(`expected ${name}`, { cause: error });
        }
        console.log(`  rejected: ${cause.message} (${name})`);
        return;
    }
    throw new Error(`expected ${name}, but the relay landed`);
}
