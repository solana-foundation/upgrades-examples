/**
 * Signs a token withdrawal with a cold key that never goes online, then
 * relays it from a hot key: the PDA moves 250 of a Token program mint, the
 * kind USDC is, to a recipient whose token account does not exist yet and
 * creates that account on the way.
 *
 * Run with `just ts-token-transfer`.
 */

import { findProgrammaticSignerPda } from '@solana-program/ed25519-programmatic-signer';
import {
    getCreateAssociatedTokenIdempotentInstructionAsync,
    getTransferCheckedInstruction,
} from '@solana-program/token';
import {
    type Address,
    createNoopSigner,
    generateKeyPairSigner,
    getTransactionSize,
    lamports,
    signBytes,
} from '@solana/kit';

import { assertProgramsDeployed, createFundedClient } from './lib/cluster';
import { executeInput, executionMessage } from './lib/signer';
import { createNonceAccount, nextNonce } from './lib/spl-nonce';
import { associatedTokenAddress, DECIMALS, uiAmount } from './lib/token';

/** 1,000 tokens at six decimals: what the PDA holds. */
const SUPPLY = 1_000_000_000n;
/** 250 tokens: what the withdrawal moves. */
const AMOUNT = 250_000_000n;

const relayer = await createFundedClient(5_000_000_000n);
await assertProgramsDeployed(relayer.rpc);
const authority = await generateKeyPairSigner();
const [pda] = await findProgrammaticSignerPda({ authority: authority.address });
const recipient = (await generateKeyPairSigner()).address;

console.log('== setup: the PDA holds 1,000 tokens ==');
console.log(`  authority: ${authority.address} (cold)`);
console.log(`  pda:       ${pda} (owns the token account)`);
// The PDA pays the rent of the token account it creates for the recipient, so
// it needs some SOL as well as tokens.
await relayer.system.instructions
    .transferSol({ amount: lamports(100_000_000n), destination: pda, source: relayer.payer })
    .sendTransaction();
const newMint = await generateKeyPairSigner();
const mint = newMint.address;
await relayer.token.instructions
    .createMint({ decimals: DECIMALS, mintAuthority: relayer.payer.address, newMint })
    .sendTransactions();
await relayer.token.instructions
    .mintToATA({ amount: SUPPLY, decimals: DECIMALS, mint, mintAuthority: relayer.payer, owner: pda })
    .sendTransactions();
const pdaAccount = await associatedTokenAddress(pda, mint);
const balance = async (account: Address) => (await relayer.token.accounts.token.fetch(account)).data.amount;
console.log(`  mint:        ${mint}`);
console.log(`  PDA account: ${pdaAccount} holds ${uiAmount(await balance(pdaAccount))}`);
console.log(`  recipient:   ${recipient} (no token account yet; the PDA creates it)`);
const nonceAccount = await createNonceAccount(relayer, pda);
const { nonce } = (await relayer.ed25519ProgrammaticSigner.accounts.nonce.fetch(nonceAccount)).data;
console.log(`  nonce account: ${nonceAccount}`);
console.log(`  nonce:         ${nonce}`);

// The cold side: the recipient's token account is created with the PDA as
// payer, and the tokens move with a TransferChecked the PDA signs. The PDA is
// a noop signer, since it has no key. Both instructions go into one execution
// message, which the cold key signs. Nothing here needs an RPC.
console.log('\n== signing on the cold side ==');
const pdaSigner = createNoopSigner(pda);
const recipientAccount = await associatedTokenAddress(recipient, mint);
const message = executionMessage({
    additionalSigners: [authority.address],
    expectedNonce: nonce,
    instructions: [
        await getCreateAssociatedTokenIdempotentInstructionAsync({ mint, owner: recipient, payer: pdaSigner }),
        getTransferCheckedInstruction({
            amount: AMOUNT,
            authority: pdaSigner,
            decimals: DECIMALS,
            destination: recipientAccount,
            mint,
            source: pdaAccount,
        }),
    ],
    nonceAccount,
    nonceAuthority: pda,
});
const signature = await signBytes(authority.keyPair.privateKey, message);
const nextNonceValue = await nextNonce(nonceAccount, nonce, message);
console.log(
    `  execution message: ${message.length} bytes, 3 instructions (ConsumeNonce, CreateAssociatedTokenAccountIdempotent, TransferChecked)`,
);

console.log('\n== relayed ==');
const { context: relay } = await relayer.sendTransaction(
    relayer.ed25519ProgrammaticSigner.instructions.execute(
        executeInput(message, new Map([[authority.address, signature]])),
    ),
);
console.log(`  relay transaction: ${getTransactionSize(relay.transaction)} bytes`);
console.log(`  landed:            ${relay.signature}`);
const fetched = await relayer.rpc
    .getTransaction(relay.signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 1 })
    .send();
console.log(`  compute units:     ${fetched?.meta?.computeUnitsConsumed}`);

console.log('\n== read back ==');
const received = await balance(recipientAccount);
console.log(
    `  recipient account: ${recipientAccount} holds ${uiAmount(received)} (created by the PDA, which paid its rent)`,
);
if (received !== AMOUNT) {
    throw new Error(`expected the recipient to hold ${AMOUNT}`);
}
const left = await balance(pdaAccount);
console.log(`  PDA account:       holds ${uiAmount(left)}`);
if (left !== SUPPLY - AMOUNT) {
    throw new Error(`expected the PDA to hold ${SUPPLY - AMOUNT}`);
}
const { nonce: advanced } = (await relayer.ed25519ProgrammaticSigner.accounts.nonce.fetch(nonceAccount)).data;
console.log(`  nonce after:       ${advanced}`);
console.log(`  expected:          ${nextNonceValue}`);
if (advanced !== nextNonceValue) {
    throw new Error('the nonce did not advance to the value computed at signing time');
}
