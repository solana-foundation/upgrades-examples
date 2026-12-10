import { getMintEncoder } from '@solana-program/token';
import { none } from '@solana/kit';
import { Surfnet } from '@solana/surfpool';
import { type Connection, PublicKey } from '@solana/web3.js';

/** 3,480 lamports per byte-year, held for the two years that made an account rent-exempt before the reduction. */
const PRE_REDUCTION_LAMPORTS_PER_BYTE = 6_960n;

/** Storage overhead the runtime adds to every account's data length when it computes rent. */
const ACCOUNT_STORAGE_OVERHEAD = 128n;

const TOKEN_AMOUNT = 1_000_000;

export type SeededAccount = { address: string; lamports: bigint };

/**
 * Creates `count` token accounts for `owner` under `program`, one per new mint, and funds each at the rent-exempt
 * minimum from before the reduction, which is where every account opened before it still sits.
 */
export async function seedOverfundedTokenAccounts(
    surfnet: Surfnet,
    connection: Connection,
    owner: string,
    program: string,
    count: number,
): Promise<SeededAccount[]> {
    // A Token-2022 mint without extensions has the same 82-byte layout as a Token mint.
    const mintData = new Uint8Array(
        getMintEncoder().encode({
            decimals: 6,
            freezeAuthority: none(),
            isInitialized: true,
            mintAuthority: none(),
            supply: BigInt(TOKEN_AMOUNT),
        }),
    );
    const mintLamports = Number(await connection.getMinimumBalanceForRentExemption(mintData.length));

    const addresses = Array.from({ length: count }, () => {
        const mint = Surfnet.newKeypair().publicKey;
        surfnet.setAccount(mint, mintLamports, mintData, program);
        surfnet.fundToken(owner, mint, TOKEN_AMOUNT, program);
        return surfnet.getAta(owner, mint, program);
    });

    const infos = await connection.getMultipleAccountsInfo(addresses.map(address => new PublicKey(address)));
    const seeded = infos.map((info, index) => {
        if (!info) throw new Error(`Surfnet did not create token account ${addresses[index]}`);
        const lamports = (BigInt(info.data.length) + ACCOUNT_STORAGE_OVERHEAD) * PRE_REDUCTION_LAMPORTS_PER_BYTE;
        return { address: addresses[index]!, lamports };
    });
    surfnet.fundSolMany(seeded.map(({ address, lamports }) => ({ address, lamports: Number(lamports) })));
    return seeded;
}
