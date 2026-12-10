'use client';

import { useLocalStorage } from '@solana/wallet-adapter';
import type { Cluster } from '@solana/web3.js';
import { createContext, type ReactNode, useContext, useMemo, useSyncExternalStore } from 'react';

const NETWORKS: readonly Cluster[] = ['mainnet', 'devnet', 'testnet'];

type SettingsState = {
    network: Cluster;
    setNetwork: (network: Cluster) => void;
};

const SettingsContext = createContext<SettingsState | null>(null);

export function useSettings(): SettingsState {
    const settings = useContext(SettingsContext);
    if (!settings) throw new Error('SettingsProvider is missing.');
    return settings;
}

export function SettingsProvider({ children }: { children: ReactNode }) {
    const [storedNetwork, setNetwork] = useLocalStorage<Cluster>('network', 'devnet');
    const network = storedNetwork === 'mainnet-beta' ? 'mainnet' : storedNetwork;
    const value = useMemo(() => ({ network, setNetwork }), [network, setNetwork]);
    return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

const noSubscription = () => () => {};

export function NetworkSelect() {
    const { network, setNetwork } = useSettings();
    const mounted = useSyncExternalStore(
        noSubscription,
        () => true,
        () => false,
    );
    if (!mounted) return null;
    return (
        <select
            className="network"
            name="network"
            aria-label="Network"
            value={network}
            onChange={event => setNetwork(event.target.value as Cluster)}
        >
            {NETWORKS.map(cluster => (
                <option key={cluster} value={cluster}>
                    {cluster}
                </option>
            ))}
        </select>
    );
}
