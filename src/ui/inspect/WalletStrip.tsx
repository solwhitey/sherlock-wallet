import type { FC } from 'react';
import React from 'react';
import type { Analysis } from '../../sim/analyze';
import { profileById, type WalletContext } from '../../utils/profiles';

const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const RECENT_BLOCKHASHES = 'SysvarRecentB1ockHashes11111111111111111111';

// What a durable-nonce wallet (Fireblocks) adds when it signs: an advanceNonceAccount instruction
// (program index, 3 account indexes, 4 data bytes, lengths) and the keys it needs that the
// transaction does not have yet: the nonce account, the RecentBlockhashes sysvar, maybe System.
function nonceCost(a: Analysis) {
  const has = (k: string) => a.accountKeys.some((m) => m.address === k);
  const newKeys = 1 + (has(RECENT_BLOCKHASHES) ? 0 : 1) + (has(SYSTEM_PROGRAM) ? 0 : 1);
  const bytes = 10 + 32 * newKeys;
  return { bytes, after: a.size + bytes, max: a.maxSize };
}

// Which wallet the dapp saw for this request, and what that wallet would change when signing.
export const WalletStrip: FC<{ wallet: WalletContext; analysis?: Analysis }> = ({ wallet, analysis }) => {
  const profile = profileById(wallet.profile);
  if (profile.id === 'sherlock') return null;
  const notes: string[] = [];
  if (wallet.total && wallet.total > 1) {
    notes.push(
      `Transaction ${(wallet.index ?? 0) + 1} of ${wallet.total}: signs one at a time, a rejection ends the batch`
    );
  }
  if (wallet.refreshBlockhash !== undefined) {
    notes.push(
      !wallet.refreshBlockhash
        ? 'Keeps the blockhash (refreshBlockhash not asked)'
        : wallet.coSigned
          ? 'Keeps the blockhash: already co-signed, despite refreshBlockhash'
          : 'Would fetch a fresh blockhash before signing (refreshBlockhash)'
    );
  }
  if (profile.id === 'fireblocks' && analysis) {
    const { bytes, after, max } = nonceCost(analysis);
    notes.push(
      `Would prepend advanceNonceAccount: +${bytes} B, +2 account locks → ${after.toLocaleString()} of ${max.toLocaleString()} B${after > max ? ' (too large)' : ''}`
    );
  } else {
    notes.push(...profile.rewrites);
  }
  return (
    <div className="mb-3 rounded-2xl border border-line px-4 py-2.5 text-xs max-[560px]:px-3">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="caps">Wallet</span>
        <span className="font-semibold">{wallet.name || profile.name}</span>
        <span className="text-ink-2">{profile.label}</span>
      </div>
      {notes.length ? (
        <ul className="mt-1 space-y-0.5 text-ink-2">
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
};
