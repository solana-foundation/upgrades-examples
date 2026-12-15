/**
 * Signs on a machine that has no network connection.
 *
 * The work is split into three steps:
 *   1. Online: read the nonce and build the execution message, unsigned.
 *   2. `reviewAndSign` runs on the cold machine. It is not given a client, so
 *      it cannot make a network call. It receives the execution message as
 *      bytes, shows what the message would do, and signs those bytes.
 *   3. Online: put the signature and the message in an `Execute` instruction
 *      and send it.
 *
 * The cold machine signs exactly the bytes it decoded and displayed. So the
 * operator approves what is shown, and nothing else.
 *
 * Run with `just ts-airgapped`.
 */

import {
    ED25519_PROGRAMMATIC_SIGNER_PROGRAM_ADDRESS,
    Ed25519ProgrammaticSignerInstruction,
    findProgrammaticSignerPda,
    identifyEd25519ProgrammaticSignerInstruction,
    parseConsumeNonceInstruction,
} from '@solana-program/ed25519-programmatic-signer';
import {
    getTransferSolInstruction,
    identifySystemInstruction,
    parseTransferSolInstruction,
    SYSTEM_PROGRAM_ADDRESS,
    SystemInstruction,
} from '@solana-program/system';
import {
    assertIsInstructionWithAccounts,
    assertIsInstructionWithData,
    createDecoderThatConsumesEntireByteArray,
    createNoopSigner,
    decompileTransactionMessage,
    generateKeyPairSigner,
    getCompiledTransactionMessageDecoder,
    getTransactionSize,
    type Instruction,
    type KeyPairSigner,
    lamports,
    type ReadonlyUint8Array,
    signBytes,
} from '@solana/kit';

import { assertProgramsDeployed, createFundedClient } from './lib/cluster';
import { executeInput, executionMessage } from './lib/signer';
import { createNonceAccount } from './lib/spl-nonce';

const AMOUNT = 10_000_000n;

/** Narrows a decompiled instruction to one with accounts and data, which the parsers need. */
function withAccountsAndData(instruction: Instruction | undefined) {
    if (instruction === undefined) {
        throw new Error('the execution message has too few instructions');
    }
    assertIsInstructionWithAccounts(instruction);
    assertIsInstructionWithData(instruction);
    return instruction;
}

/**
 * Step 2, on the cold machine. It has no client, so it cannot reach the
 * network.
 *
 * It receives the execution message as bytes. It decodes them, prints what it
 * finds, and refuses anything but one System transfer. Then it signs the same
 * bytes with the cold key.
 */
async function reviewAndSign(authority: KeyPairSigner, message: ReadonlyUint8Array) {
    const compiled = createDecoderThatConsumesEntireByteArray(getCompiledTransactionMessageDecoder()).decode(message);
    if (compiled.version !== 1) {
        throw new Error('the execution message must be v1');
    }
    // `Execute` carries no transaction config, so the program rebuilds the
    // message without one. A config here would be signed but never applied.
    if (compiled.configMask !== 0) {
        throw new Error('an execution message has no transaction config');
    }
    const signers = compiled.staticAccounts.slice(0, compiled.header.numSignerAccounts);
    console.log(`  signers:       ${JSON.stringify(signers)}`);
    const [first, second, ...others] = decompileTransactionMessage(compiled).instructions;

    // The first instruction binds the message to a nonce account. The parsers
    // below check only the number of accounts and decode the data of any
    // instruction they are given, so check the program and the instruction
    // first. The same bytes sent to another program would mean something else.
    const consumeNonce = withAccountsAndData(first);
    if (
        consumeNonce.programAddress !== ED25519_PROGRAMMATIC_SIGNER_PROGRAM_ADDRESS ||
        identifyEd25519ProgrammaticSignerInstruction(consumeNonce) !==
            Ed25519ProgrammaticSignerInstruction.ConsumeNonce ||
        consumeNonce.accounts.length !== 2
    ) {
        throw new Error('the first instruction is not ConsumeNonce for the programmatic signer program');
    }
    const { accounts } = parseConsumeNonceInstruction(consumeNonce);
    console.log(`  nonce account: ${accounts.nonceAccount.address} (authority ${accounts.authority.address})`);
    // The lifetime slot holds the nonce value the message consumes.
    console.log(`  nonce:         ${compiled.lifetimeToken}`);

    // The action. This example expects exactly one System transfer and refuses
    // to sign anything else.
    const action = withAccountsAndData(second);
    if (
        others.length > 0 ||
        action.programAddress !== SYSTEM_PROGRAM_ADDRESS ||
        identifySystemInstruction(action) !== SystemInstruction.TransferSol
    ) {
        throw new Error('the action is not exactly one System transfer');
    }
    const transfer = parseTransferSolInstruction(action);
    console.log(
        `  action:        transfer ${transfer.data.amount} lamports from ${transfer.accounts.source.address} to ${transfer.accounts.destination.address}`,
    );

    // Sign the bytes that were just decoded and shown.
    return await signBytes(authority.keyPair.privateKey, message);
}

// Setup, done online by the relayer. The cold key's PDA is funded, and a nonce
// account is created with the PDA as its authority. Neither step needs the
// cold key to sign; only its public key is used.
const relayer = await createFundedClient(2_000_000_000n);
await assertProgramsDeployed(relayer.rpc);
const recipient = (await generateKeyPairSigner()).address;
const authority = await generateKeyPairSigner();
const [pda] = await findProgrammaticSignerPda({ authority: authority.address });
await relayer.system.instructions
    .transferSol({ amount: lamports(1_000_000_000n), destination: pda, source: relayer.payer })
    .sendTransaction();
const nonceAccount = await createNonceAccount(relayer, pda);
console.log('== setup ==');
console.log(`  authority:     ${authority.address} (cold)`);
console.log(`  pda:           ${pda} (holds the funds)`);
console.log(`  nonce account: ${nonceAccount}`);

// Step 1, online. Read the nonce and build the execution message for the
// transfer. Nothing is signed here; only the cold key's address is needed.
console.log('\n== online: prepare the execution message ==');
const { nonce } = (await relayer.ed25519ProgrammaticSigner.accounts.nonce.fetch(nonceAccount)).data;
const message = executionMessage({
    additionalSigners: [authority.address],
    expectedNonce: nonce,
    instructions: [
        getTransferSolInstruction({ amount: AMOUNT, destination: recipient, source: createNoopSigner(pda) }),
    ],
    nonceAccount,
    nonceAuthority: pda,
});
console.log(`  to the cold machine: the execution message, ${message.length} bytes`);

console.log('\n== offline: review and sign ==');
const signature = await reviewAndSign(authority, message);
console.log(`  to the online machine: the signature, ${signature.length} bytes`);

// Step 3, online. Put the cold key's signature and the execution message in
// an Execute instruction, and send it. Any funded key can relay. It cannot
// change the message, because the signature is over its bytes.
console.log('\n== online: relay ==');
const { context: relay } = await relayer.sendTransaction(
    relayer.ed25519ProgrammaticSigner.instructions.execute(
        executeInput(message, new Map([[authority.address, signature]])),
    ),
);
console.log(`  relay transaction: ${getTransactionSize(relay.transaction)} bytes`);
console.log(`  landed:            ${relay.signature}`);

console.log('\n== read back ==');
const { value: balance } = await relayer.rpc.getBalance(recipient, { commitment: 'confirmed' }).send();
console.log(`  recipient balance: ${balance} lamports`);
if (balance !== AMOUNT) {
    throw new Error(`expected the recipient to hold ${AMOUNT} lamports`);
}
