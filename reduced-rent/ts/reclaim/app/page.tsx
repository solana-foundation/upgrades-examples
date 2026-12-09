'use client';

import { useWallet, WalletMultiButton } from '@solana/wallet-adapter';

import { PublicEndpointWarning } from '../components/PublicEndpointWarning';
import { Reclaim } from '../components/Reclaim';
import { NetworkSelect } from '../components/Settings';

export default function Page() {
    const { connected } = useWallet();
    return (
        <main>
            <header>
                <span className="brand">Reclaim rent</span>
                <div className="toolbar">
                    <NetworkSelect />
                    {connected && <WalletMultiButton />}
                </div>
            </header>
            <div className="intro">
                <h1>Rent got cheaper. Take back the difference.</h1>
                <p>
                    Token accounts opened before the{' '}
                    <a href="https://solana.com/upgrades/reduced-rent" target="_blank" rel="noreferrer">
                        rent reduction
                    </a>{' '}
                    still hold the old rent-exempt deposit. <code>WithdrawExcessLamports</code> sends everything above
                    the new minimum back to your wallet, without closing the account or touching its tokens.
                </p>
            </div>
            <PublicEndpointWarning />
            <div aria-live="polite">
                <Reclaim />
            </div>
        </main>
    );
}
