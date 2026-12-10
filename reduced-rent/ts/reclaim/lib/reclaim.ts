import {
    getTokenDecoder,
    getWithdrawExcessLamportsInstruction as getTokenWithdrawExcessLamportsInstruction,
    TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import {
    getWithdrawExcessLamportsInstruction as getToken2022WithdrawExcessLamportsInstruction,
    TOKEN_2022_PROGRAM_ADDRESS,
} from '@solana-program/token-2022';
import {
    type Address,
    appendTransactionMessageInstructions,
    type Blockhash,
    compileTransaction,
    createNoopSigner,
    createTransactionMessage,
    estimateResourceLimitsFactory,
    fillTransactionMessageProvisoryResourceLimits,
    getBase58Decoder,
    getTransactionEncoder,
    isSome,
    pipe,
    setTransactionMessageComputeUnitLimit,
    setTransactionMessageFeePayer,
    setTransactionMessageLifetimeUsingBlockhash,
    setTransactionMessageLoadedAccountsDataSizeLimit,
    setTransactionMessagePriorityFeeLamports,
} from '@solana/kit';
import {
    type Connection,
    PublicKey,
    SendTransactionError,
    TransactionExpiredBlockheightExceededError,
    VersionedTransaction,
} from '@solana/web3.js';

export const DEFAULT_PRIORITY_FEE_LAMPORTS = 5_000n;

/** A v1 fee is 5,000 lamports per signature plus `priorityFeeLamports`, and each reclaim transaction has one signer. */
export function feePerTransaction(priorityFeeLamports: bigint): bigint {
    return 5_000n + priorityFeeLamports;
}

/** v1 messages are rejected above 64 account addresses, which binds well before the 4,096-byte size limit. */
const MAX_ACCOUNT_ADDRESSES = 64;

/**
 * Headroom over the simulated compute units, in case execution costs more than the simulation measured. Under v1 the
 * priority fee is a flat total, so a higher limit costs nothing.
 */
const COMPUTE_UNIT_HEADROOM = 1.1;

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

export type ReclaimTransactionResult =
    /** Landed and succeeded; the amounts are its accounts' balance changes on chain. */
    | { status: 'reclaimed'; signature: string; accounts: number; fee: bigint; reclaimed: bigint }
    /** Landed and failed, so nothing moved, but the fee was still charged. */
    | { status: 'failed'; signature: string; error: string; fee: bigint }
    /** May have landed, but the RPC never returned it, so its outcome and amounts are unavailable. */
    | { status: 'unknown'; signature: string; error: string }
    /** Certainly never landed: the RPC rejected it, or its blockhash expired first. It cost nothing. */
    | { status: 'dropped'; signature: string; error: string };

export type ReclaimSummary = {
    /** Totals over `reclaimed` and `failed` results; any `unknown` one may add to them. */
    accounts: number;
    reclaimed: bigint;
    fees: bigint;
    transactions: ReclaimTransactionResult[];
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

/**
 * One v1 message withdrawing every account's excess to its owner. Its resource limits are provisory placeholders,
 * so it is the size it will be once they are estimated.
 */
export function createReclaimTransactionMessage(
    owner: Address,
    accounts: readonly ReclaimableAccount[],
    lifetime: { blockhash: Blockhash; lastValidBlockHeight: bigint },
    priorityFeeLamports = DEFAULT_PRIORITY_FEE_LAMPORTS,
) {
    // The wallet signs later; the noop signer only marks the owner as the instruction's required signer.
    const authority = createNoopSigner(owner);
    const instructions = accounts.map(({ address: source, program }) => {
        const input = { authority, destination: owner, source };
        return program === TOKEN_PROGRAM_ADDRESS
            ? getTokenWithdrawExcessLamportsInstruction(input)
            : getToken2022WithdrawExcessLamportsInstruction(input);
    });
    return pipe(
        createTransactionMessage({ version: 1 }),
        m => setTransactionMessageFeePayer(owner, m),
        m => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        m => appendTransactionMessageInstructions(instructions, m),
        m => setTransactionMessagePriorityFeeLamports(priorityFeeLamports, m),
        fillTransactionMessageProvisoryResourceLimits,
    );
}

/**
 * Unsigned reclaim transactions, all on one blockhash, ready to hand to `signAllTransactions`. Each one's compute unit
 * and loaded accounts data size limits are measured by simulating it, with headroom on the compute units.
 */
export async function planReclaim(
    connection: Connection,
    owner: PublicKey,
    accounts: readonly ReclaimableAccount[],
    priorityFeeLamports = DEFAULT_PRIORITY_FEE_LAMPORTS,
): Promise<ReclaimPlan> {
    const estimateResourceLimits = estimateResourceLimitsFactory({ rpc: connection.rpc });
    const lifetime = await connection.getLatestBlockhash();
    const transactions = await Promise.all(
        batchReclaimableAccounts(accounts).map(async (batch, index) => {
            const draft = createReclaimTransactionMessage(owner.address, batch, lifetime, priorityFeeLamports);
            const limits = await estimateResourceLimits(draft, { commitment: 'confirmed' }).catch((error: unknown) => {
                // kit's estimation errors say only to inspect `cause`, which holds the simulation's own error.
                const reason = error instanceof Error && error.cause instanceof Error ? error.cause : error;
                throw new Error(
                    `Simulating reclaim transaction ${index + 1} failed, so nothing was sent. An account may have ` +
                        `changed since the scan; check again to rescan. (${errorMessage(reason)})`,
                    { cause: error },
                );
            });
            const message = pipe(
                draft,
                m =>
                    setTransactionMessageComputeUnitLimit(
                        Math.ceil(limits.computeUnitLimit * COMPUTE_UNIT_HEADROOM),
                        m,
                    ),
                m => setTransactionMessageLoadedAccountsDataSizeLimit(limits.loadedAccountsDataSizeLimit, m),
            );
            // wallet-adapter signs @solana/web3.js transactions, so hand it the same wire bytes as one.
            const bytes = getTransactionEncoder().encode(compileTransaction(message));
            return { accounts: batch, transaction: VersionedTransaction.deserialize(new Uint8Array(bytes)) };
        }),
    );
    return { ...lifetime, transactions };
}

/**
 * Sends the signed transactions of `plan`, in the order they were planned, and reports each one from the chain.
 * Amounts come from balance changes, not the scan: an account already emptied from another tab gives nothing, and
 * lamports that arrived after the scan are withdrawn too.
 */
export async function sendReclaim(
    connection: Connection,
    plan: ReclaimPlan,
    signed: readonly VersionedTransaction[],
): Promise<ReclaimSummary> {
    const transactions = await Promise.all(
        signed.map((transaction, index) =>
            sendAndRead(connection, plan, transaction, plan.transactions[index]!.accounts),
        ),
    );
    const summary: ReclaimSummary = { accounts: 0, fees: 0n, reclaimed: 0n, transactions };
    for (const result of transactions) {
        if (result.status === 'reclaimed') {
            summary.accounts += result.accounts;
            summary.reclaimed += result.reclaimed;
        }
        if (result.status === 'reclaimed' || result.status === 'failed') {
            summary.fees += result.fee;
        }
    }
    return summary;
}

/**
 * Sends one transaction and reads its outcome back from the chain. Short of the RPC rejecting it outright, whatever
 * goes wrong on the way leaves the transaction possibly landed, so it is looked up before it is classified.
 */
async function sendAndRead(
    connection: Connection,
    plan: ReclaimPlan,
    transaction: VersionedTransaction,
    accounts: readonly ReclaimableAccount[],
): Promise<ReclaimTransactionResult> {
    const signature = getBase58Decoder().decode(transaction.signatures[0]!);
    let problem: unknown;
    try {
        await connection.sendRawTransaction(transaction.serialize());
    } catch (error) {
        // The RPC answered with an error, so it never forwarded the transaction.
        if (error instanceof SendTransactionError) return { error: error.message, signature, status: 'dropped' };
        problem = error;
    }
    if (problem === undefined) {
        try {
            const lifetime = await confirmationLifetime(connection, plan, transaction);
            const { value } = await connection.confirmTransaction({ ...lifetime, signature });
            problem = value.err ?? undefined;
        } catch (error) {
            // A transaction that landed and failed can also reject with its raw TransactionError, not an Error.
            problem = error;
        }
    }

    // web3.js checks the signature's status once more before reporting an expired blockhash, so one lookup is enough.
    const expired = problem instanceof TransactionExpiredBlockheightExceededError;
    const landed = await getLandedTransaction(connection, signature, expired ? 1 : 10);
    if (!landed) {
        if (expired) {
            return { error: 'Its blockhash expired before it landed.', signature, status: 'dropped' };
        }
        const error = problem === undefined ? 'It confirmed, but the RPC did not return it.' : errorMessage(problem);
        return { error, signature, status: 'unknown' };
    }
    const { meta, transaction: landedTransaction } = landed;
    if (meta.err) return { error: stringify(meta.err), fee: meta.fee, signature, status: 'failed' };

    const sources = new Set<string>(accounts.map(({ address }) => address));
    const withdrawn = landedTransaction.message.staticAccountKeys
        .map((key, index) => (sources.has(key.address) ? meta.preBalances[index]! - meta.postBalances[index]! : 0n))
        .filter(amount => amount > 0n);
    return {
        accounts: withdrawn.length,
        fee: meta.fee,
        reclaimed: withdrawn.reduce((total, amount) => total + amount, 0n),
        signature,
        status: 'reclaimed',
    };
}

/**
 * A wallet may refresh the blockhash it signs over. The newest blockhash the cluster has processed expires no earlier
 * than whichever one the wallet chose, so its expiry is a safe bound to confirm against.
 */
async function confirmationLifetime(connection: Connection, plan: ReclaimPlan, transaction: VersionedTransaction) {
    const { recentBlockhash } = transaction.message;
    if (recentBlockhash === plan.blockhash) {
        return { blockhash: plan.blockhash, lastValidBlockHeight: plan.lastValidBlockHeight };
    }
    const { lastValidBlockHeight } = await connection.getLatestBlockhash('processed');
    return { blockhash: recentBlockhash, lastValidBlockHeight };
}

/** An RPC node can report a signature confirmed a moment before it serves the transaction itself. */
async function getLandedTransaction(connection: Connection, signature: string, attempts: number) {
    for (let attempt = 1; attempt <= attempts; attempt++) {
        const response = await connection
            .getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 1 })
            .catch(() => null);
        if (response?.meta) return { meta: response.meta, transaction: response.transaction };
        if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, 500));
    }
    return null;
}

export function errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return typeof error === 'string' ? error : stringify(error);
}

function stringify(value: unknown): string {
    return JSON.stringify(value, (_, entry: unknown) => (typeof entry === 'bigint' ? `${entry}` : entry));
}
