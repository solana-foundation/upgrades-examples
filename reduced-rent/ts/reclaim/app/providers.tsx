'use client';

import { ConnectionProvider, type WalletError, WalletModalProvider, WalletProvider } from '@solana/wallet-adapter';
import { type Cluster, clusterApiUrl } from '@solana/web3.js';
import type { ReactNode } from 'react';

import { SettingsProvider, useSettings } from '../components/Settings';

const CHAINS = {
    devnet: 'solana:devnet',
    mainnet: 'solana:mainnet',
    'mainnet-beta': 'solana:mainnet',
    testnet: 'solana:testnet',
} as const;

const CONNECTION_CONFIG = {
    commitment: 'confirmed' as const,
    wsEndpoint: (process.env.NEXT_PUBLIC_RPC_URL && process.env.NEXT_PUBLIC_WS_URL) || undefined,
};

function rpcEndpoint(network: Cluster): string {
    if (process.env.NEXT_PUBLIC_RPC_URL) return process.env.NEXT_PUBLIC_RPC_URL;
    return CHAINS[network] === 'solana:mainnet'
        ? process.env.NEXT_PUBLIC_MAINNET_RPC_URL || clusterApiUrl(network)
        : clusterApiUrl(network);
}

function onError(error: WalletError) {
    console.error(error);
}

function WalletContextProvider({ children }: { children: ReactNode }) {
    const { network } = useSettings();
    return (
        <ConnectionProvider endpoint={rpcEndpoint(network)} config={CONNECTION_CONFIG}>
            <WalletProvider chain={CHAINS[network]} autoConnect onError={onError}>
                <WalletModalProvider>{children}</WalletModalProvider>
            </WalletProvider>
        </ConnectionProvider>
    );
}

export function Providers({ children }: { children: ReactNode }) {
    return (
        <SettingsProvider>
            <WalletContextProvider>{children}</WalletContextProvider>
        </SettingsProvider>
    );
}
