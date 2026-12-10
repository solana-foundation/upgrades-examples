'use client';

import { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { useConnection, useWallet, WalletMultiButton } from '@solana/wallet-adapter';
import { useEffect, useRef, useState } from 'react';

import {
    batchReclaimableAccounts,
    DEFAULT_PRIORITY_FEE_LAMPORTS,
    errorMessage,
    feePerTransaction,
    findReclaimableAccounts,
    planReclaim,
    type ReclaimableAccount,
    type ReclaimSummary,
    type ReclaimTransactionResult,
    sendReclaim,
} from '../lib/reclaim';
import { useSettings } from './Settings';

type State =
    | { status: 'scanning' }
    | { status: 'ready' | 'preparing' | 'signing' | 'sending'; accounts: ReclaimableAccount[] }
    | { status: 'done'; summary: ReclaimSummary }
    | { status: 'failed'; message: string };

const PRIORITY_FEE_LAMPORTS = BigInt(process.env.NEXT_PUBLIC_PRIORITY_FEE_LAMPORTS || DEFAULT_PRIORITY_FEE_LAMPORTS);

const SOL = new Intl.NumberFormat('en-US', { maximumFractionDigits: 9 });

function formatSol(lamports: bigint): string {
    return SOL.format(Number(lamports) / 1e9);
}

function shorten(value: string): string {
    return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function plural(count: number, noun: string): string {
    return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function useExplorerUrl(): (path: string) => string {
    const { network } = useSettings();
    const customUrl = process.env.NEXT_PUBLIC_RPC_URL;
    const query = customUrl
        ? `?cluster=custom&customUrl=${encodeURIComponent(customUrl)}`
        : network === 'mainnet'
          ? ''
          : `?cluster=${network}`;
    return path => `https://explorer.solana.com/${path}${query}`;
}

export function Reclaim() {
    const { connection } = useConnection();
    const { publicKey, signAllTransactions, supportedTransactionVersions } = useWallet();
    const [state, setState] = useState<State>({ status: 'scanning' });
    const [scans, setScans] = useState(0);
    const rescan = () => setScans(count => count + 1);
    // Bumped on every scan, so results that arrive after the wallet, network, or scan changed are dropped.
    const session = useRef(0);

    useEffect(() => {
        if (!publicKey) return;
        const id = ++session.current;
        setState({ status: 'scanning' });
        findReclaimableAccounts(connection, publicKey).then(
            accounts => {
                if (session.current === id) setState({ accounts, status: 'ready' });
            },
            (error: unknown) => {
                if (session.current === id) setState({ message: errorMessage(error), status: 'failed' });
            },
        );
    }, [connection, publicKey, scans]);

    if (!publicKey) return <ConnectPrompt />;

    async function reclaim(accounts: ReclaimableAccount[]) {
        if (!publicKey || !signAllTransactions) return;
        const id = session.current;
        const update = (next: State) => {
            if (session.current === id) setState(next);
        };
        try {
            update({ accounts, status: 'preparing' });
            const plan = await planReclaim(connection, publicKey, accounts, PRIORITY_FEE_LAMPORTS);
            update({ accounts, status: 'signing' });
            const signed = await signAllTransactions(plan.transactions.map(({ transaction }) => transaction));
            update({ accounts, status: 'sending' });
            const summary = await sendReclaim(connection, plan, signed);
            update(
                summary.transactions.some(mayHaveLanded)
                    ? { status: 'done', summary }
                    : { message: summary.transactions.map(describe).join('\n'), status: 'failed' },
            );
        } catch (error) {
            update({ message: errorMessage(error), status: 'failed' });
        }
    }

    const unsupported = !signAllTransactions
        ? 'This wallet cannot sign transactions for the page to send, so it cannot sign the reclaim batch.'
        : supportedTransactionVersions?.has(1)
          ? undefined
          : 'This wallet does not support v1 transactions yet.';

    switch (state.status) {
        case 'scanning':
            return (
                <section className="card scanning">
                    <span className="spinner" aria-hidden />
                    Checking your token accounts…
                </section>
            );
        case 'failed':
            return (
                <section className="card" role="alert">
                    <p className="eyebrow error">Something went wrong</p>
                    <p className="message">{state.message}</p>
                    <button type="button" className="secondary" onClick={rescan}>
                        Try again
                    </button>
                </section>
            );
        case 'done':
            return <Summary summary={state.summary} onRescan={rescan} />;
        default:
            return state.accounts.length ? (
                <Notice
                    accounts={state.accounts}
                    status={state.status}
                    unsupported={unsupported}
                    onReclaim={() => void reclaim(state.accounts)}
                />
            ) : (
                <section className="card empty">
                    <p className="eyebrow">All clear</p>
                    <p className="message">None of your token accounts hold SOL above the rent-exempt minimum.</p>
                </section>
            );
    }
}

function ConnectPrompt() {
    return (
        <section className="card prompt">
            <h2>See what your token accounts can give back</h2>
            <p className="lede">
                Connect a wallet to check every Token and Token-2022 account it owns for SOL above the new rent-exempt
                minimum.
            </p>
            <WalletMultiButton />
        </section>
    );
}

function Notice({
    accounts,
    onReclaim,
    status,
    unsupported,
}: {
    accounts: ReclaimableAccount[];
    onReclaim: () => void;
    status: 'ready' | 'preparing' | 'signing' | 'sending';
    unsupported: string | undefined;
}) {
    const explorerUrl = useExplorerUrl();
    const total = accounts.reduce((sum, { excess }) => sum + excess, 0n);
    const transactions = batchReclaimableAccounts(accounts).length;
    const fees = feePerTransaction(PRIORITY_FEE_LAMPORTS) * BigInt(transactions);
    const blocked =
        unsupported ?? (total <= fees ? 'The network fees would cost at least as much as this reclaims.' : undefined);
    const pending = {
        preparing: 'Preparing transactions…',
        ready: undefined,
        sending: `Sending ${plural(transactions, 'transaction')}…`,
        signing: 'Approve in your wallet…',
    }[status];

    return (
        <section className="card notice">
            <p className="eyebrow">
                <span className="dot" aria-hidden />
                SOL to reclaim
            </p>
            <p className="amount">
                {formatSol(total)}
                <span className="unit">SOL</span>
            </p>
            <p className="lede">
                is sitting above the rent-exempt minimum in {plural(accounts.length, 'token account')}. Withdrawing it
                leaves every account open and every token balance where it is.
            </p>
            <div className="cta">
                <button
                    type="button"
                    className="primary"
                    disabled={pending !== undefined || blocked !== undefined}
                    onClick={onReclaim}
                >
                    {pending ?? `Reclaim ${formatSol(total)} SOL`}
                </button>
                <p className="fine">
                    {plural(transactions, 'v1 transaction')}, one approval · ~{formatSol(fees)} SOL in fees
                </p>
            </div>
            {blocked && <p className="callout">{blocked}</p>}
            <details className="accounts">
                <summary>View {plural(accounts.length, 'account')}</summary>
                <div className="table-scroll">
                    <table>
                        <thead>
                            <tr>
                                <th>Account</th>
                                <th>Program</th>
                                <th className="num">Excess</th>
                            </tr>
                        </thead>
                        <tbody>
                            {accounts.map(account => (
                                <tr key={account.address}>
                                    <td>
                                        <a
                                            className="mono"
                                            href={explorerUrl(`address/${account.address}`)}
                                            target="_blank"
                                            rel="noreferrer"
                                        >
                                            {shorten(account.address)}
                                        </a>
                                    </td>
                                    <td>{account.program === TOKEN_PROGRAM_ADDRESS ? 'Token' : 'Token-2022'}</td>
                                    <td className="num">{formatSol(account.excess)} SOL</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </details>
        </section>
    );
}

function mayHaveLanded(result: ReclaimTransactionResult): boolean {
    return result.status !== 'dropped';
}

function describe(result: ReclaimTransactionResult): string {
    const transaction = `Transaction ${shorten(result.signature)}`;
    switch (result.status) {
        case 'reclaimed':
            return `${transaction} reclaimed ${formatSol(result.reclaimed)} SOL.`;
        case 'failed':
            return `${transaction} landed but failed (${result.error}). Nothing was withdrawn; its fee is counted above.`;
        case 'unknown':
            return `${transaction} may have landed: ${result.error} It is not counted above; check it in the explorer.`;
        case 'dropped':
            return `${transaction} did not land: ${result.error}`;
    }
}

function Summary({ onRescan, summary }: { onRescan: () => void; summary: ReclaimSummary }) {
    const explorerUrl = useExplorerUrl();
    const net = summary.reclaimed - summary.fees;
    const issues = summary.transactions.filter(({ status }) => status !== 'reclaimed');
    const unknown = summary.transactions.filter(({ status }) => status === 'unknown').length;
    const atLeast = unknown > 0 ? '≥ ' : '';

    return (
        <section className="card summary">
            {issues.length === 0 && (
                <span className="check" aria-hidden>
                    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.5">
                        <path d="M5 12.5l4.5 4.5L19 7.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                </span>
            )}
            <p className="eyebrow">Reclaimed</p>
            <p className="amount">
                {atLeast}
                {formatSol(summary.reclaimed)}
                <span className="unit">SOL</span>
            </p>
            {unknown > 0 && (
                <p className="fine">
                    {plural(unknown, 'transaction')} may have landed but could not be read back, so these totals leave{' '}
                    {unknown === 1 ? 'it' : 'them'} out.
                </p>
            )}
            <dl className="stats">
                <div>
                    <dt>Accounts</dt>
                    <dd>
                        {atLeast}
                        {summary.accounts}
                    </dd>
                </div>
                <div>
                    <dt>Transactions</dt>
                    <dd>{summary.transactions.filter(mayHaveLanded).length}</dd>
                </div>
                <div>
                    <dt>Network fees</dt>
                    <dd>
                        {atLeast}
                        {formatSol(summary.fees)} SOL
                    </dd>
                </div>
                <div>
                    <dt>Net to wallet</dt>
                    {unknown > 0 ? (
                        <dd>Unavailable</dd>
                    ) : (
                        <dd className={net > 0n ? 'positive' : undefined}>
                            {net > 0n ? '+' : ''}
                            {formatSol(net)} SOL
                        </dd>
                    )}
                </div>
            </dl>
            <ul className="signatures">
                {summary.transactions.filter(mayHaveLanded).map(({ signature, status }) => (
                    <li key={signature} data-status={status}>
                        <a href={explorerUrl(`tx/${signature}`)} target="_blank" rel="noreferrer">
                            {shorten(signature)} ↗
                        </a>
                    </li>
                ))}
            </ul>
            {issues.length > 0 && (
                <ul className="callout issues" role="alert">
                    {issues.map(result => (
                        <li key={result.signature}>{describe(result)}</li>
                    ))}
                </ul>
            )}
            <button type="button" className="secondary" onClick={onRescan}>
                Check again
            </button>
        </section>
    );
}
