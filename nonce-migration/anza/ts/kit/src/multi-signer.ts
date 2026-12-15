/**
 * Two cold approvers sign one token withdrawal on separate machines, and a
 * hot key relays it once it holds both signatures.
 *
 * Each cold key has its own PDA. The tokens belong to a Token program
 * multisig whose two signers are those PDAs, so neither approver can move
 * them alone. Both keys sign the same execution message; relaying with one
 * signature is rejected, and relaying with both lands.
 *
 * Run with `just ts-multi-signer`.
 */

import { findProgrammaticSignerPda } from '@solana-program/ed25519-programmatic-signer';
import {
    getCreateAssociatedTokenIdempotentInstructionAsync,
    getMultisigSize,
    getTransferCheckedInstruction,
    TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import {
    type Address,
    createNoopSigner,
    generateKeyPairSigner,
    getBase58Decoder,
    getCompiledTransactionMessageDecoder,
    getTransactionSize,
    isSolanaError,
    signBytes,
    type SignatureBytes,
    SOLANA_ERROR__FAILED_TO_SEND_TRANSACTION,
    SOLANA_ERROR__INSTRUCTION_ERROR__MISSING_REQUIRED_SIGNATURE,
    unwrapSimulationError,
} from '@solana/kit';

import { assertProgramsDeployed, createFundedClient } from './lib/cluster';
import { executeInput, executionMessage } from './lib/signer';
import { createNonceAccount, nextNonce } from './lib/spl-nonce';
import { associatedTokenAddress, DECIMALS, uiAmount } from './lib/token';

/** 1,000 tokens at six decimals: what the multisig holds. */
const SUPPLY = 1_000_000_000n;
/** 250 tokens: what the withdrawal moves. */
const AMOUNT = 250_000_000n;

const relayer = await createFundedClient(5_000_000_000n);
await assertProgramsDeployed(relayer.rpc);
const first = await generateKeyPairSigner();
const second = await generateKeyPairSigner();
const [firstPda] = await findProgrammaticSignerPda({ authority: first.address });
const [secondPda] = await findProgrammaticSignerPda({ authority: second.address });
const recipient = (await generateKeyPairSigner()).address;

console.log('== setup: a 2-of-2 multisig holds 1,000 tokens ==');
console.log(`  first approver:  ${first.address} (cold)`);
console.log(`  its pda:         ${firstPda}`);
console.log(`  second approver: ${second.address} (cold)`);
console.log(`  its pda:         ${secondPda}`);

// Create the 2-of-2 multisig: a Token program account that lists both PDAs as
// signers with a threshold of 2. The relayer pays its rent. Creating it needs
// no cold signature, because the PDAs are only recorded as signers here; they
// sign later, when tokens are withdrawn.
const newMultisig = await generateKeyPairSigner();
const multisig = newMultisig.address;
await relayer.sendTransaction([
    relayer.system.instructions.createAccount({
        lamports: await relayer.getMinimumBalance(getMultisigSize()),
        newAccount: newMultisig,
        programAddress: TOKEN_PROGRAM_ADDRESS,
        space: getMultisigSize(),
    }),
    relayer.token.instructions.initializeMultisig2({ m: 2, multisig, signers: [firstPda, secondPda] }),
]);
const newMint = await generateKeyPairSigner();
const mint = newMint.address;
await relayer.token.instructions
    .createMint({ decimals: DECIMALS, mintAuthority: relayer.payer.address, newMint })
    .sendTransactions();
await relayer.token.instructions
    .mintToATA({ amount: SUPPLY, decimals: DECIMALS, mint, mintAuthority: relayer.payer, owner: multisig })
    .sendTransactions();
await relayer.sendTransaction(
    await getCreateAssociatedTokenIdempotentInstructionAsync({ mint, owner: recipient, payer: relayer.payer }),
);
const multisigAccount = await associatedTokenAddress(multisig, mint);
const recipientAccount = await associatedTokenAddress(recipient, mint);
const balance = async (account: Address) => (await relayer.token.accounts.token.fetch(account)).data.amount;
console.log(`  multisig:        ${multisig} (needs both PDAs)`);
console.log(`  its account:     ${multisigAccount} holds ${uiAmount(await balance(multisigAccount))}`);

// The withdrawal needs one nonce account, as every action does. A nonce
// account has a single authority, so one of the two PDAs has to be chosen;
// this uses the first.
const nonceAccount = await createNonceAccount(relayer, firstPda);
const { nonce } = (await relayer.ed25519ProgrammaticSigner.accounts.nonce.fetch(nonceAccount)).data;
console.log(`  nonce account:   ${nonceAccount}`);
console.log(`  nonce:           ${nonce}`);

// Build the message the approvers will sign. This happens once, on any
// machine, and needs no key. The action is a TransferChecked out of the
// multisig's token account, with both PDAs as its signers (noop signers,
// since a PDA has no key). Both cold keys are additional signers of the
// execution message: no instruction names them, but their signatures are
// what let their PDAs sign.
console.log('\n== the execution message both approvers sign ==');
const message = executionMessage({
    additionalSigners: [first.address, second.address],
    expectedNonce: nonce,
    instructions: [
        getTransferCheckedInstruction({
            amount: AMOUNT,
            authority: multisig,
            decimals: DECIMALS,
            destination: recipientAccount,
            mint,
            multiSigners: [createNoopSigner(firstPda), createNoopSigner(secondPda)],
            source: multisigAccount,
        }),
    ],
    nonceAccount,
    nonceAuthority: firstPda,
});
const nextNonceValue = await nextNonce(nonceAccount, nonce, message);
const decoded = getCompiledTransactionMessageDecoder().decode(message);
if (decoded.version !== 1) {
    throw new Error('the execution message must be v1');
}
const requiredSigners = decoded.staticAccounts.slice(0, decoded.header.numSignerAccounts);
console.log(`  execution message: ${message.length} bytes, ${requiredSigners.length} required signers`);
console.log(`  required signers:  ${JSON.stringify(requiredSigners)} (both PDAs and both cold keys)`);

// Each approver signs the execution message's bytes on its own machine. The
// two signatures are independent of each other, so the approvers can sign in
// any order. Here the second one signs first.
console.log('\n== signing on each cold side ==');
const secondSignature = await signBytes(second.keyPair.privateKey, message);
console.log(`  second approver: ${getBase58Decoder().decode(secondSignature)}`);
const firstSignature = await signBytes(first.keyPair.privateKey, message);
console.log(`  first approver:  ${getBase58Decoder().decode(firstSignature)}`);

// The hot side. First relay with only the first approver's signature. The
// second PDA is a required signer of the message, and nothing vouches for it:
// its cold key has not signed. So the program rejects the relay.
console.log('\n== relayed with one signature ==');
const firstOnly = relayer.ed25519ProgrammaticSigner.instructions.execute(
    executeInput(message, new Map([[first.address, firstSignature]])),
);
try {
    await firstOnly.sendTransaction();
    throw new Error('expected the relay to be rejected, but it landed');
} catch (error) {
    // The client simulates before sending, so the rejection arrives wrapped
    // in a simulation error.
    const cause = isSolanaError(error, SOLANA_ERROR__FAILED_TO_SEND_TRANSACTION)
        ? unwrapSimulationError(error.cause)
        : error;
    if (!isSolanaError(cause, SOLANA_ERROR__INSTRUCTION_ERROR__MISSING_REQUIRED_SIGNATURE)) {
        throw new Error('expected MissingRequiredSignature', { cause: error });
    }
    console.log(`  rejected: ${cause.message} (MissingRequiredSignature)`);
}

// With both. Each signature travels with its signer's index among the
// message's account keys, so the order they were collected in does not
// matter.
console.log('\n== relayed with both ==');
const collected = new Map<Address, SignatureBytes>([
    [second.address, secondSignature],
    [first.address, firstSignature],
]);
const both = executeInput(message, collected);
console.log(`  signature indexes: ${JSON.stringify(both.signatures.map(({ accountIndex }) => accountIndex))}`);
const { context: relay } = await relayer.sendTransaction(relayer.ed25519ProgrammaticSigner.instructions.execute(both));
console.log(`  relay transaction: ${getTransactionSize(relay.transaction)} bytes`);
console.log(`  landed:            ${relay.signature}`);
const fetched = await relayer.rpc
    .getTransaction(relay.signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 1 })
    .send();
console.log(`  compute units:     ${fetched?.meta?.computeUnitsConsumed}`);

console.log('\n== read back ==');
const received = await balance(recipientAccount);
console.log(`  recipient account: ${recipientAccount} holds ${uiAmount(received)}`);
if (received !== AMOUNT) {
    throw new Error(`expected the recipient to hold ${AMOUNT}`);
}
const left = await balance(multisigAccount);
console.log(`  multisig account:  holds ${uiAmount(left)}`);
if (left !== SUPPLY - AMOUNT) {
    throw new Error(`expected the multisig to hold ${SUPPLY - AMOUNT}`);
}
const { nonce: advanced } = (await relayer.ed25519ProgrammaticSigner.accounts.nonce.fetch(nonceAccount)).data;
console.log(`  nonce after:       ${advanced}`);
console.log(`  expected:          ${nextNonceValue}`);
if (advanced !== nextNonceValue) {
    throw new Error('the nonce did not advance to the value computed at signing time');
}
