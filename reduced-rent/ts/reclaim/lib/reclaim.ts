import {
    getTokenDecoder,
    getWithdrawExcessLamportsInstruction as getTokenWithdrawExcessLamportsInstruction,
    TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import {
    getWithdrawExcessLamportsInstruction as getToken2022WithdrawExcessLamportsInstruction,
    TOKEN_2022_PROGRAM_ADDRESS,
} from '@solana-program/token-2022';
import { type Address, type Blockhash, createNoopSigner, isSome } from '@solana/kit';
import { type Connection, MessageV1, PublicKey, VersionedTransaction } from '@solana/web3.js';

export const PRIORITY_FEE_LAMPORTS = 5_000n;

/** A v1 fee is 5,000 lamports per signature plus `priorityFeeLamports`, and each reclaim transaction has one signer. */
export const FEE_PER_TRANSACTION = 5_000n + PRIORITY_FEE_LAMPORTS;

/** v1 messages are rejected above 64 account addresses, which binds well before the 4,096-byte size limit. */
const MAX_ACCOUNT_ADDRESSES = 64;

const COMPUTE_UNITS_PER_WITHDRAW = 3_000;

/** Covers both token programs' program data (Token-2022's is ~1.4 MB on mainnet) and the accounts withdrawn from. */
const LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 4 * 1024 * 1024;

const TOKEN_PROGRAMS = [TOKEN_PROGRAM_ADDRESS, TOKEN_2022_PROGRAM_ADDRESS] as const;

export type TokenProgram = (typeof TOKEN_PROGRAMS)[number];

export type ReclaimableAccount = {
    address: Address;
    program: TokenProgram;
    lamports: bigint;
    rentExemptMinimum: bigint;
    excess: bigint;
};

export type ReclaimPlan = {
    blockhash: Blockhash;
    lastValidBlockHeight: bigint;
    transactions: { accounts: ReclaimableAccount[]; transaction: VersionedTransaction }[];
};

export type ReclaimSummary = {
    accounts: number;
    reclaimed: bigint;
    fees: bigint;
    signatures: string[];
    errors: string[];
};

const tokenDecoder = getTokenDecoder();

/** Every Token and Token-2022 account `owner` holds with lamports above its rent-exempt minimum. */
export async function findReclaimableAccounts(connection: Connection, owner: PublicKey): Promise<ReclaimableAccount[]> {
    const tokenAccounts = (
        await Promise.all(
            TOKEN_PROGRAMS.map(async program => {
                const { value } = await connection.getTokenAccountsByOwner(owner, {
                    programId: new PublicKey(program),
                });
                return value.map(({ account, pubkey }) => ({
                    address: pubkey.address,
                    data: account.data,
                    lamports: account.lamports,
                    program,
                }));
            }),
        )
    ).flat();

    // Token-2022 accounts open with the same 165-byte layout as Token accounts, so one decoder reads both.
    // Wrapped SOL keeps its token balance as lamports, and WithdrawExcessLamports rejects it.
    const withdrawable = tokenAccounts.filter(({ data }) => !isSome(tokenDecoder.decode(data).isNative));

    const sizes = [...new Set(withdrawable.map(({ data }) => data.length))];
    const minimums = new Map(
        await Promise.all(
            sizes.map(async size => [size, await connection.getMinimumBalanceForRentExemption(size)] as const),
        ),
    );

    return withdrawable
        .map(({ data, ...account }) => {
            const rentExemptMinimum = minimums.get(data.length)!;
            return { ...account, excess: account.lamports - rentExemptMinimum, rentExemptMinimum };
        })
        .filter(({ excess }) => excess > 0n);
}

/** Splits accounts into groups that each fit one v1 transaction. */
export function batchReclaimableAccounts(accounts: readonly ReclaimableAccount[]): ReclaimableAccount[][] {
    const batches: ReclaimableAccount[][] = [];
    for (const account of accounts) {
        const batch = batches.at(-1);
        if (batch && countAddresses([...batch, account]) <= MAX_ACCOUNT_ADDRESSES) {
            batch.push(account);
        } else {
            batches.push([account]);
        }
    }
    return batches;
}

/** The owner pays, signs, and receives, so a batch addresses the owner, each token program it calls, and its accounts. */
function countAddresses(batch: readonly ReclaimableAccount[]): number {
    return 1 + new Set(batch.map(({ program }) => program)).size + batch.length;
}

/** One v1 transaction withdrawing every account's excess to its owner. */
export function buildReclaimTransaction(
    owner: PublicKey,
    accounts: readonly ReclaimableAccount[],
    recentBlockhash: Blockhash,
): VersionedTransaction {
    // The wallet signs later; the noop signer only marks the owner as the instruction's required signer.
    const authority = createNoopSigner(owner.address);
    const instructions = accounts.map(({ address: source, program }) => {
        const input = { authority, destination: owner.address, source };
        return program === TOKEN_PROGRAM_ADDRESS
            ? getTokenWithdrawExcessLamportsInstruction(input)
            : getToken2022WithdrawExcessLamportsInstruction(input);
    });
    return new VersionedTransaction(
        MessageV1.compile({
            instructions,
            payerKey: owner,
            recentBlockhash,
            transactionConfig: {
                computeUnitLimit: COMPUTE_UNITS_PER_WITHDRAW * accounts.length,
                loadedAccountsDataSizeLimit: LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
                priorityFeeLamports: PRIORITY_FEE_LAMPORTS,
            },
        }),
    );
}

/** Unsigned reclaim transactions, all on one blockhash, ready to hand to `signAllTransactions`. */
export async function planReclaim(
    connection: Connection,
    owner: PublicKey,
    accounts: readonly ReclaimableAccount[],
): Promise<ReclaimPlan> {
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
    return {
        blockhash,
        lastValidBlockHeight,
        transactions: batchReclaimableAccounts(accounts).map(batch => ({
            accounts: batch,
            transaction: buildReclaimTransaction(owner, batch, blockhash),
        })),
    };
}

type LandedTransaction = {
    accounts: number;
    error?: string;
    fee: bigint;
    reclaimed: bigint;
    signature: string;
};

/**
 * Sends the signed transactions of `plan`, in the order they were planned, and totals what landed from each one's
 * balance changes on chain. That can differ from the scan: an account already emptied from another tab gives nothing,
 * and lamports that arrived after the scan are withdrawn too.
 */
export async function sendReclaim(
    connection: Connection,
    plan: ReclaimPlan,
    signed: readonly VersionedTransaction[],
): Promise<ReclaimSummary> {
    const results = await Promise.allSettled(
        signed.map((transaction, index) =>
            sendAndRead(connection, plan, transaction, plan.transactions[index]!.accounts),
        ),
    );

    const landed = results.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []));
    const succeeded = landed.filter(({ error }) => error === undefined);
    return {
        accounts: succeeded.reduce((total, { accounts }) => total + accounts, 0),
        errors: results.flatMap(result =>
            result.status === 'rejected'
                ? [errorMessage(result.reason)]
                : result.value.error === undefined
                  ? []
                  : [result.value.error],
        ),
        fees: landed.reduce((total, { fee }) => total + fee, 0n),
        reclaimed: succeeded.reduce((total, { reclaimed }) => total + reclaimed, 0n),
        signatures: succeeded.map(({ signature }) => signature),
    };
}

async function sendAndRead(
    connection: Connection,
    plan: ReclaimPlan,
    transaction: VersionedTransaction,
    accounts: readonly ReclaimableAccount[],
): Promise<LandedTransaction> {
    const signature = await connection.sendRawTransaction(transaction.serialize());
    try {
        await connection.confirmTransaction({ ...(await lifetime(connection, plan, transaction)), signature });
    } catch (error) {
        // A transaction that landed and failed rejects with its raw TransactionError rather than an Error; its
        // fee was still charged, so read it back like any other landed transaction.
        if (error instanceof Error) throw error;
    }

    const { meta, transaction: landed } = await getLandedTransaction(connection, signature);
    const sources = new Set<string>(accounts.map(({ address }) => address));
    const withdrawn = landed.message.staticAccountKeys
        .map((key, index) => (sources.has(key.address) ? meta.preBalances[index]! - meta.postBalances[index]! : 0n))
        .filter(amount => amount > 0n);
    return {
        accounts: withdrawn.length,
        error: meta.err ? `Transaction ${signature} failed: ${stringify(meta.err)}` : undefined,
        fee: meta.fee,
        reclaimed: withdrawn.reduce((total, amount) => total + amount, 0n),
        signature,
    };
}

/** A wallet may refresh the blockhash it signs over; the latest blockhash's expiry bounds whichever one it chose. */
async function lifetime(connection: Connection, plan: ReclaimPlan, transaction: VersionedTransaction) {
    const { recentBlockhash } = transaction.message;
    if (recentBlockhash === plan.blockhash) return plan;
    const { lastValidBlockHeight } = await connection.getLatestBlockhash();
    return { blockhash: recentBlockhash, lastValidBlockHeight };
}

/** An RPC node can report a signature confirmed a moment before it serves the transaction itself. */
async function getLandedTransaction(connection: Connection, signature: string) {
    for (let attempt = 0; attempt < 10; attempt++) {
        const response = await connection.getTransaction(signature, {
            commitment: 'confirmed',
            maxSupportedTransactionVersion: 1,
        });
        if (response?.meta) return { meta: response.meta, transaction: response.transaction };
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new Error(`Transaction ${signature} was confirmed, but the RPC did not return it`);
}

export function errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return typeof error === 'string' ? error : stringify(error);
}

function stringify(value: unknown): string {
    return JSON.stringify(value, (_, entry: unknown) => (typeof entry === 'bigint' ? `${entry}` : entry));
}
