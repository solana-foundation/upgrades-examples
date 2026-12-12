/**
 * Building the message a cold key signs, and the `Execute` instruction that
 * carries it. The cold key signs the execution message's bytes with
 * `signBytes`, and the relayer sends `Execute` with the client's
 * `ed25519ProgrammaticSigner` plugin.
 *
 * ```text
 * relay transaction        signed by the hot relayer, fresh blockhash, pays the fee
 * └─ Execute instruction   to the programmatic signer program, carrying the authority signatures
 *    └─ execution message      signed by the cold authority; ix[0] is ConsumeNonce, "blockhash" is the nonce
 *       └─ the action          ordinary instructions, run by CPI with the PDA as signer
 * ```
 */

import { type ExecuteInput, getConsumeNonceInstruction } from '@solana-program/ed25519-programmatic-signer';
import {
    type Address,
    createNoopSigner,
    getAddressDecoder,
    getCompiledTransactionMessageDecoder,
    getCompiledTransactionMessageEncoder,
    type Instruction,
    isSignerRole,
    isWritableRole,
    type ReadonlyUint8Array,
    type SignatureBytes,
    type TransactionSigner,
} from '@solana/kit';

/** One account of the execution message, with its privileges merged across every place it appears. */
type MessageAccount = {
    address: Address;
    invoked: boolean;
    referencedInPayload: boolean;
    signer: boolean;
    writable: boolean;
};

/** The inputs of an execution message, named as in core's `message::execution_message`. */
export type ExecutionMessageInput = {
    /**
     * Required signers that no instruction names, such as the cold keys behind
     * the PDAs. They stay read-only unless an instruction writes to them.
     */
    additionalSigners: readonly Address[];
    /** The nonce value the message consumes; it goes in the lifetime slot. */
    expectedNonce: Address;
    /** The action. Wherever a PDA signs, name it with `createNoopSigner`. */
    instructions: readonly Instruction[];
    nonceAccount: Address;
    /** The nonce account's stored authority. It has to be a PDA or a relay signer. */
    nonceAuthority: Address;
};

/**
 * Builds the execution message: a v1 message whose first instruction is the
 * `ConsumeNonce` marker, followed by the action, with the nonce in the
 * lifetime slot and no transaction config. Authorities sign its bytes.
 *
 * Mirrors core's `message::execution_message` byte for byte, so a message
 * built here and one built by the Rust client have the same signature and
 * the same next nonce. Kit's `compileTransactionMessage` orders accounts
 * differently and cannot list a signer that no instruction names, so the
 * message is compiled here and serialized with kit's v1 encoder. Core's final
 * `validate()` is not repeated, so a message over the v1 limits is only
 * rejected when it is relayed.
 *
 *
 * 1. Every account of `ConsumeNonce`, then of each instruction (its accounts,
 *    then its program), then each additional signer, once each in that order,
 *    with privileges merged.
 * 2. If no non-program signer is writable, the first signer that no
 *    instruction of the action names is made writable, because a v1 message
 *    needs one at index 0.
 * 3. A stable sort: signers first, writable first, and a writable signer that
 *    is also a program after the other writable signers.
 */
export function executionMessage(input: ExecutionMessageInput): ReadonlyUint8Array {
    return getCompiledTransactionMessageEncoder().encode(compileExecutionMessage(input));
}

/**
 * Builds a cancellation: an execution message with no action over the same
 * nonce, plus `salt` as a read-only unsigned account. Relaying it advances the
 * nonce, so every message signed over the old value is rejected. The salt
 * makes the value it advances to unpredictable until the salt is chosen; pass
 * 32 random bytes.
 *
 * Mirrors core's `message::cancellation_message`.
 */
export function cancellationMessage(
    input: Omit<ExecutionMessageInput, 'instructions'>,
    salt: ReadonlyUint8Array,
): ReadonlyUint8Array {
    const message = compileExecutionMessage({ ...input, instructions: [] });
    // The read-only unsigned accounts come last, so appending one moves no
    // instruction's account indexes.
    return getCompiledTransactionMessageEncoder().encode({
        ...message,
        header: { ...message.header, numReadonlyNonSignerAccounts: message.header.numReadonlyNonSignerAccounts + 1 },
        numStaticAccounts: message.numStaticAccounts + 1,
        staticAccounts: [...message.staticAccounts, getAddressDecoder().decode(salt)],
    });
}

function compileExecutionMessage({
    additionalSigners,
    expectedNonce,
    instructions,
    nonceAccount,
    nonceAuthority,
}: ExecutionMessageInput) {
    const consumeNonce = getConsumeNonceInstruction({ authority: createNoopSigner(nonceAuthority), nonceAccount });
    const accounts: MessageAccount[] = [];
    const add = (account: MessageAccount) => {
        const existing = accounts.find(({ address }) => address === account.address);
        if (existing === undefined) {
            accounts.push(account);
            return;
        }
        existing.signer ||= account.signer;
        existing.writable ||= account.writable;
        existing.invoked ||= account.invoked;
        existing.referencedInPayload ||= account.referencedInPayload;
    };
    for (const [index, instruction] of [consumeNonce, ...instructions].entries()) {
        for (const { address, role } of instruction.accounts ?? []) {
            add({
                address,
                invoked: false,
                referencedInPayload: index > 0,
                signer: isSignerRole(role),
                writable: isWritableRole(role),
            });
        }
        add({
            address: instruction.programAddress,
            invoked: true,
            referencedInPayload: false,
            signer: false,
            writable: false,
        });
    }
    for (const address of additionalSigners) {
        add({ address, invoked: false, referencedInPayload: false, signer: true, writable: false });
    }

    if (!accounts.some(a => a.signer && a.writable && !a.invoked)) {
        const fallback = accounts.find(a => a.signer && !a.invoked && !a.referencedInPayload);
        if (fallback === undefined) {
            throw new Error('no signer can be account 0: every signer is named read-only by the action');
        }
        fallback.writable = true;
    }

    // The sort key (!signer, !writable, writable invoked signer) as one number.
    const rank = (a: MessageAccount) =>
        (a.signer ? 0 : 4) + (a.writable ? 0 : 2) + (a.signer && a.writable && a.invoked ? 1 : 0);
    accounts.sort((a, b) => rank(a) - rank(b));

    const staticAccounts = accounts.map(({ address }) => address);
    const indexOf = (address: Address) => staticAccounts.indexOf(address);
    const compiled = [consumeNonce, ...instructions].map(instruction => ({
        accounts: (instruction.accounts ?? []).map(({ address }) => indexOf(address)),
        data: instruction.data ?? new Uint8Array(),
        program: indexOf(instruction.programAddress),
    }));
    return {
        configMask: 0,
        configValues: [],
        header: {
            numReadonlyNonSignerAccounts: accounts.filter(a => !a.signer && !a.writable).length,
            numReadonlySignerAccounts: accounts.filter(a => a.signer && !a.writable).length,
            numSignerAccounts: accounts.filter(a => a.signer).length,
        },
        instructionHeaders: compiled.map(({ accounts, data, program }) => ({
            numInstructionAccounts: accounts.length,
            numInstructionDataBytes: data.length,
            programAccountIndex: program,
        })),
        instructionPayloads: compiled.map(({ accounts, data }) => ({
            instructionAccountIndices: accounts,
            instructionData: data,
        })),
        lifetimeToken: expectedNonce,
        numInstructions: compiled.length,
        numStaticAccounts: staticAccounts.length,
        staticAccounts,
        version: 1 as const,
    };
}

/**
 * The input of the client's `Execute` builder for a signed execution message.
 *
 * `signatures` maps each authority that signed `message` to its signature.
 * Each one is sent with the authority's index among the message's account
 * keys, in index order, so the order the authorities signed in does not
 * matter. `relaySigners` are keys that sign the relay transaction itself and
 * whose signature `Execute` forwards to the action; they are passed as
 * signers so the client collects their signatures when it sends.
 *
 * Throws if `message` is not a v1 message or carries a transaction config.
 */
export function executeInput(
    message: ReadonlyUint8Array,
    signatures: ReadonlyMap<Address, SignatureBytes>,
    relaySigners: readonly TransactionSigner[] = [],
): ExecuteInput {
    const decoded = getCompiledTransactionMessageDecoder().decode(message);
    if (decoded.version !== 1) {
        throw new Error('an execution message is a v1 message');
    }
    // `Execute` carries no transaction config, so the program rebuilds the
    // message without one and a signature over a config would not verify.
    if (decoded.configMask !== 0) {
        throw new Error('an execution message has no transaction config');
    }
    const { header, staticAccounts } = decoded;
    const signerIndex = (address: Address) => {
        const index = staticAccounts.indexOf(address);
        if (index < 0 || index >= header.numSignerAccounts) {
            throw new Error(`${address} is not a required signer of the execution message`);
        }
        return index;
    };
    return {
        accountKeys: staticAccounts.map(address => relaySigners.find(signer => signer.address === address) ?? address),
        expectedNonce: decoded.lifetimeToken as Address,
        header: {
            numReadonlySignedAccounts: header.numReadonlySignerAccounts,
            numReadonlyUnsignedAccounts: header.numReadonlyNonSignerAccounts,
            numRequiredSignatures: header.numSignerAccounts,
        },
        instructions: decoded.instructionHeaders.map((instructionHeader, i) => ({
            accounts: decoded.instructionPayloads[i]!.instructionAccountIndices,
            data: decoded.instructionPayloads[i]!.instructionData,
            programIdIndex: instructionHeader.programAccountIndex,
        })),
        relaySigners: relaySigners.map(({ address }) => signerIndex(address)),
        signatures: [...signatures]
            .map(([address, signature]) => ({ accountIndex: signerIndex(address), signature }))
            .sort((a, b) => a.accountIndex - b.accountIndex),
    };
}
