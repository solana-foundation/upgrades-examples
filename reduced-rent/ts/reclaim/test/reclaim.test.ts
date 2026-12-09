import { getTokenDecoder, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { Surfnet } from '@solana/surfpool';
import { Connection, Keypair, PublicKey, type VersionedTransaction } from '@solana/web3.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FEE_PER_TRANSACTION, findReclaimableAccounts, planReclaim, sendReclaim } from '../lib/reclaim';
import { type SeededAccount, seedOverfundedTokenAccounts } from '../scripts/seed';

const NATIVE_MINT = 'So11111111111111111111111111111111111111112';

const tokenDecoder = getTokenDecoder();

describe('reclaiming excess rent from token accounts', () => {
    let surfnet: Surfnet;
    let connection: Connection;
    let owner: Keypair;
    let seeded: SeededAccount[];

    /** Stands in for the wallet's `signAllTransactions`. */
    async function signAllTransactions(transactions: VersionedTransaction[]): Promise<VersionedTransaction[]> {
        for (const transaction of transactions) {
            await transaction.sign([owner]);
        }
        return transactions;
    }

    async function fetchTokenAccounts() {
        const responses = await Promise.all(
            [TOKEN_PROGRAM_ADDRESS, TOKEN_2022_PROGRAM_ADDRESS].map(program =>
                connection.getTokenAccountsByOwner(owner.publicKey, { programId: new PublicKey(program) }),
            ),
        );
        return responses
            .flatMap(({ value }) => value)
            .map(({ account, pubkey }) => ({
                address: pubkey.address,
                amount: tokenDecoder.decode(account.data).amount,
            }))
            .sort((a, b) => a.address.localeCompare(b.address));
    }

    beforeAll(async () => {
        surfnet = Surfnet.start();
        connection = new Connection(surfnet.rpcUrl, { commitment: 'confirmed', wsEndpoint: surfnet.wsUrl });
        owner = await Keypair.generate();
        surfnet.fundSol(owner.address, 1_000_000_000);

        seeded = [
            ...(await seedOverfundedTokenAccounts(surfnet, connection, owner.address, TOKEN_PROGRAM_ADDRESS, 100)),
            ...(await seedOverfundedTokenAccounts(surfnet, connection, owner.address, TOKEN_2022_PROGRAM_ADDRESS, 50)),
        ];

        // Neither has anything to reclaim: wrapped SOL's lamports are its token balance, and a new account sits at the minimum.
        surfnet.fundToken(owner.address, NATIVE_MINT, 1_000_000_000);
        surfnet.fundToken(owner.address, Surfnet.newKeypair().publicKey, 1);
    });

    afterAll(() => surfnet?.stop());

    it('finds every over-funded account and nothing else', async () => {
        const accounts = await findReclaimableAccounts(connection, owner.publicKey);

        expect(accounts.map(({ address, lamports }) => ({ address, lamports })).sort(byAddress)).toEqual(
            [...seeded].sort(byAddress),
        );
        for (const account of accounts) {
            expect(account.excess).toBeGreaterThan(0n);
            expect(account.excess).toBe(account.lamports - account.rentExemptMinimum);
        }
    });

    it('packs 150 withdrawals into three v1 transactions', async () => {
        const plan = await planReclaim(
            connection,
            owner.publicKey,
            await findReclaimableAccounts(connection, owner.publicKey),
        );

        expect(plan.transactions.map(({ accounts }) => accounts.length)).toEqual([62, 61, 27]);
        for (const { transaction } of plan.transactions) {
            expect(transaction.version).toBe(1);
            expect(transaction.message.staticAccountKeys.length).toBeLessThanOrEqual(64);
            expect(transaction.serialize().length).toBeLessThanOrEqual(4096);
        }
    });

    it('reclaims every account in one signing pass and reports what it reclaimed', async () => {
        const accounts = await findReclaimableAccounts(connection, owner.publicKey);
        const tokenAccountsBefore = await fetchTokenAccounts();
        const balanceBefore = await connection.getBalance(owner.publicKey);

        const plan = await planReclaim(connection, owner.publicKey, accounts);
        const signed = await signAllTransactions(plan.transactions.map(({ transaction }) => transaction));
        const summary = await sendReclaim(connection, plan, signed);

        expect(summary).toEqual({
            accounts: 150,
            errors: [],
            fees: 3n * FEE_PER_TRANSACTION,
            reclaimed: accounts.reduce((total, { excess }) => total + excess, 0n),
            signatures: expect.any(Array),
        });
        expect(summary.signatures).toHaveLength(3);
        expect(await connection.getBalance(owner.publicKey)).toBe(balanceBefore + summary.reclaimed - summary.fees);

        expect(await findReclaimableAccounts(connection, owner.publicKey)).toEqual([]);
        expect(await fetchTokenAccounts()).toEqual(tokenAccountsBefore);
    });

    it('reports only what moved when the scan is stale', async () => {
        await seedOverfundedTokenAccounts(surfnet, connection, owner.address, TOKEN_PROGRAM_ADDRESS, 3);
        const stale = await findReclaimableAccounts(connection, owner.publicKey);
        const first = await planReclaim(connection, owner.publicKey, stale);
        await sendReclaim(connection, first, await signAllTransactions(first.transactions.map(t => t.transaction)));

        const balanceBefore = await connection.getBalance(owner.publicKey);
        const again = await planReclaim(connection, owner.publicKey, stale);
        const summary = await sendReclaim(
            connection,
            again,
            await signAllTransactions(again.transactions.map(t => t.transaction)),
        );

        expect(summary).toEqual({
            accounts: 0,
            errors: [],
            fees: FEE_PER_TRANSACTION,
            reclaimed: 0n,
            signatures: expect.any(Array),
        });
        expect(await connection.getBalance(owner.publicKey)).toBe(balanceBefore - FEE_PER_TRANSACTION);
    });
});

function byAddress(a: { address: string }, b: { address: string }): number {
    return a.address.localeCompare(b.address);
}
