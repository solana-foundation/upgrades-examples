import { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { type Blockhash, compileTransaction, getTransactionEncoder } from '@solana/kit';
import {
    type Connection,
    Keypair,
    SendTransactionError,
    TransactionExpiredBlockheightExceededError,
    VersionedTransaction,
} from '@solana/web3.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    createReclaimTransactionMessage,
    DEFAULT_PRIORITY_FEE_LAMPORTS,
    feePerTransaction,
    type ReclaimableAccount,
    type ReclaimPlan,
    sendReclaim,
} from '../lib/reclaim';

const PLANNED_BLOCKHASH = '11111111111111111111111111111111' as Blockhash;
const WITHDRAWN = 1_000n;
const FEE = feePerTransaction(DEFAULT_PRIORITY_FEE_LAMPORTS);

type Overrides = Partial<
    Record<'confirmTransaction' | 'getLatestBlockhash' | 'getTransaction' | 'sendRawTransaction', unknown>
>;

/** A Connection whose send and confirm succeed and whose RPC never returns the transaction, unless overridden. */
function stubConnection(overrides: Overrides) {
    const connection = {
        confirmTransaction: vi.fn(() => Promise.resolve({ context: { slot: 1n }, value: { err: null } })),
        getLatestBlockhash: vi.fn(),
        getTransaction: vi.fn(() => Promise.resolve(null)),
        sendRawTransaction: vi.fn(() => Promise.resolve('sent')),
        ...overrides,
    };
    return { connection, rpc: connection as unknown as Connection };
}

async function signedPlan(blockhash = PLANNED_BLOCKHASH) {
    const owner = await Keypair.generate();
    const accounts: ReclaimableAccount[] = await Promise.all(
        [0, 1].map(async () => ({
            address: (await Keypair.generate()).address,
            excess: WITHDRAWN,
            lamports: 2_000_000n,
            program: TOKEN_PROGRAM_ADDRESS,
            rentExemptMinimum: 2_000_000n - WITHDRAWN,
        })),
    );
    const message = createReclaimTransactionMessage(owner.address, accounts, {
        blockhash,
        lastValidBlockHeight: 100n,
    });
    const transaction = VersionedTransaction.deserialize(
        new Uint8Array(getTransactionEncoder().encode(compileTransaction(message))),
    );
    await transaction.sign([owner]);
    const plan: ReclaimPlan = {
        blockhash: PLANNED_BLOCKHASH,
        lastValidBlockHeight: 100n,
        transactions: [{ accounts, transaction }],
    };
    return { accounts, plan, transaction };
}

/** A `getTransaction` response in which each of `accounts` lost `WITHDRAWN` lamports, or nothing moved if it failed. */
function landedResponse(transaction: VersionedTransaction, accounts: ReclaimableAccount[], err: unknown = null) {
    const sources = new Set<string>(accounts.map(({ address }) => address));
    const keys = transaction.message.staticAccountKeys;
    const preBalances = keys.map(() => 2_000_000n);
    return {
        meta: {
            err,
            fee: FEE,
            postBalances: keys.map((key, index) =>
                err === null && sources.has(key.address) ? preBalances[index]! - WITHDRAWN : preBalances[index]!,
            ),
            preBalances,
        },
        transaction: { message: { staticAccountKeys: keys } },
    };
}

/** Runs `sendReclaim` while fake timers skip the waits between `getTransaction` retries. */
async function sendWithFakeTimers(rpc: Connection, plan: ReclaimPlan, transaction: VersionedTransaction) {
    vi.useFakeTimers();
    const pending = sendReclaim(rpc, plan, [transaction]);
    await vi.runAllTimersAsync();
    return await pending;
}

describe('classifying sent reclaim transactions', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('reads back a landed failure, and its fee, when confirmation rejects with the raw error', async () => {
        const { accounts, plan, transaction } = await signedPlan();
        const err = { InstructionError: [0, { Custom: 13 }] };
        const { rpc } = stubConnection({
            // web3.js rejects with the raw TransactionError here, which is the behavior under test.
            // oxlint-disable-next-line typescript/prefer-promise-reject-errors
            confirmTransaction: vi.fn(() => Promise.reject(err)),
            getTransaction: vi.fn(() => Promise.resolve(landedResponse(transaction, accounts, err))),
        });

        expect(await sendReclaim(rpc, plan, [transaction])).toEqual({
            accounts: 0,
            fees: FEE,
            reclaimed: 0n,
            transactions: [
                {
                    error: expect.stringContaining('InstructionError'),
                    fee: FEE,
                    signature: expect.any(String),
                    status: 'failed',
                },
            ],
        });
    });

    it('counts a reclaim that landed even though confirmation threw', async () => {
        const { accounts, plan, transaction } = await signedPlan();
        const { rpc } = stubConnection({
            confirmTransaction: vi.fn(() => Promise.reject(new Error('429 Too Many Requests'))),
            getTransaction: vi.fn(() => Promise.resolve(landedResponse(transaction, accounts))),
        });

        expect(await sendReclaim(rpc, plan, [transaction])).toMatchObject({
            accounts: 2,
            fees: FEE,
            reclaimed: 2n * WITHDRAWN,
            transactions: [{ status: 'reclaimed' }],
        });
    });

    it('keeps a confirmed transaction the RPC never returns as unknown, out of the totals', async () => {
        const { plan, transaction } = await signedPlan();
        const { rpc } = stubConnection({});

        expect(await sendWithFakeTimers(rpc, plan, transaction)).toEqual({
            accounts: 0,
            fees: 0n,
            reclaimed: 0n,
            transactions: [
                {
                    error: 'It confirmed, but the RPC did not return it.',
                    signature: expect.any(String),
                    status: 'unknown',
                },
            ],
        });
    });

    it('keeps a transaction whose confirmation failed for another reason as unknown', async () => {
        const { plan, transaction } = await signedPlan();
        const { rpc } = stubConnection({
            confirmTransaction: vi.fn(() => Promise.reject(new Error('429 Too Many Requests'))),
        });

        expect((await sendWithFakeTimers(rpc, plan, transaction)).transactions).toEqual([
            { error: '429 Too Many Requests', signature: expect.any(String), status: 'unknown' },
        ]);
    });

    it('drops a transaction whose blockhash expired before it landed, after one lookup', async () => {
        const { plan, transaction } = await signedPlan();
        const { connection, rpc } = stubConnection({
            confirmTransaction: vi.fn(() => Promise.reject(new TransactionExpiredBlockheightExceededError('sent'))),
        });

        expect((await sendReclaim(rpc, plan, [transaction])).transactions).toEqual([
            { error: expect.any(String), signature: expect.any(String), status: 'dropped' },
        ]);
        expect(connection.getTransaction).toHaveBeenCalledTimes(1);
    });

    it('drops a transaction the RPC rejects without looking for it', async () => {
        const { plan, transaction } = await signedPlan();
        const { connection, rpc } = stubConnection({
            sendRawTransaction: vi.fn(() =>
                Promise.reject(
                    new SendTransactionError({
                        action: 'simulate',
                        signature: '',
                        transactionMessage: 'Blockhash not found',
                    }),
                ),
            ),
        });

        expect((await sendReclaim(rpc, plan, [transaction])).transactions).toEqual([
            { error: expect.stringContaining('Blockhash not found'), signature: expect.any(String), status: 'dropped' },
        ]);
        expect(connection.confirmTransaction).not.toHaveBeenCalled();
        expect(connection.getTransaction).not.toHaveBeenCalled();
    });

    it('confirms against the blockhash the wallet signed when it refreshed the planned one', async () => {
        const walletBlockhash = (await Keypair.generate()).address as string as Blockhash;
        const { accounts, plan, transaction } = await signedPlan(walletBlockhash);
        const { connection, rpc } = stubConnection({
            getLatestBlockhash: vi.fn(() =>
                Promise.resolve({ blockhash: walletBlockhash, lastValidBlockHeight: 250n }),
            ),
            getTransaction: vi.fn(() => Promise.resolve(landedResponse(transaction, accounts))),
        });

        await sendReclaim(rpc, plan, [transaction]);

        expect(connection.getLatestBlockhash).toHaveBeenCalledWith('processed');
        expect(connection.confirmTransaction).toHaveBeenCalledWith(
            expect.objectContaining({ blockhash: walletBlockhash, lastValidBlockHeight: 250n }),
        );
    });
});
