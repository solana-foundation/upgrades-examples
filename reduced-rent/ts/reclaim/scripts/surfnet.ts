// Run with `just surfnet <wallet address>` to drive the page against a local Surfnet.

import { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import { Surfnet } from '@solana/surfpool';
import { Connection } from '@solana/web3.js';

import { seedOverfundedTokenAccounts } from './seed';

const owner = process.argv[2];
if (!owner) {
    throw new Error('Pass the address of the wallet you will connect: `just surfnet <wallet address>`');
}

const surfnet = Surfnet.start();
const connection = new Connection(surfnet.rpcUrl, 'confirmed');
surfnet.fundSol(owner, 1_000_000_000);
const seeded = [
    ...(await seedOverfundedTokenAccounts(surfnet, connection, owner, TOKEN_PROGRAM_ADDRESS, 80)),
    ...(await seedOverfundedTokenAccounts(surfnet, connection, owner, TOKEN_2022_PROGRAM_ADDRESS, 40)),
];

console.log(`Surfnet is up with ${seeded.length} over-funded token accounts for ${owner}. In another terminal:\n`);
console.log(`  NEXT_PUBLIC_RPC_URL=${surfnet.rpcUrl} NEXT_PUBLIC_WS_URL=${surfnet.wsUrl} just dev\n`);
console.log('Ctrl-C to stop.');

process.on('SIGINT', () => {
    surfnet.stop();
    process.exit(0);
});
setInterval(() => {}, 60_000);
