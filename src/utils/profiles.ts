// Wallet profiles: Sherlock presents itself to dapps as a given kind of wallet, with that wallet's
// Wallet Standard capabilities and failure modes, so a dapp's per-wallet code paths can be tested
// (version gating, the v1 -> v0 fallback, Ledger's missing signMessage, multisig ephemeral signers,
// batch handling, WalletConnect peers). Sherlock still holds no keys: every sign request opens the
// inspector and is answered with the profile's response, never with a signature.
//
// Kept in chrome.storage.local (not the UI's localStorage) because the content script reads it before
// injecting the page script, which gets it as a JSON attribute on its own <script> tag.

export type ProfileId =
  | 'sherlock'
  | 'hot'
  | 'hot-rewrite'
  | 'v0-only'
  | 'v1-reject'
  | 'ledger'
  | 'ledger-extension'
  | 'squads'
  | 'fireblocks'
  | 'privy'
  | 'legacy-adapter';

export type TxVersionName = 'legacy' | 0 | 1;

export type WalletProfile = {
  id: ProfileId;
  label: string;
  // Default name registered with the Wallet Standard (the dapp matches some wallets by name).
  name: string;
  versions: TxVersionName[];
  signMessage: boolean;
  // `fuse:getEphemeralSigners`, exposed by SquadsX and Fuse.
  ephemeralSigners: boolean;
  // How a request for several transactions is handled: one prompt for all, one at a time (a
  // rejection stops the rest), or refused outright.
  batch: 'one-prompt' | 'sequential' | 'reject';
  // Advertises v1 but fails v1 signing with an internal error (-32603), like a wallet whose
  // signer lags its declared versions: the dapp should fall back to v0 and remember it.
  rejectV1: boolean;
  // Register with the Wallet Standard; and/or expose the legacy `window.phantom.solana` provider.
  standard: boolean;
  phantomProvider: boolean;
  // Answers without waiting for the user (embedded wallets that auto-sign).
  autoSign: boolean;
  // Reaches the dapp as a WalletConnect peer instead of an injected wallet.
  walletConnect: boolean;
  // What the real wallet changes in a transaction when it signs, shown in the inspector.
  rewrites: string[];
  summary: string;
};

const HOT = {
  signMessage: true,
  ephemeralSigners: false,
  batch: 'one-prompt',
  rejectV1: false,
  standard: true,
  phantomProvider: false,
  autoSign: false,
  walletConnect: false,
  rewrites: [],
} as const;
const NO_V1: TxVersionName[] = ['legacy', 0];
const ALL: TxVersionName[] = ['legacy', 0, 1];

export const PROFILES: WalletProfile[] = [
  {
    ...HOT,
    id: 'sherlock',
    label: 'Sherlock',
    name: 'Sherlock Wallet',
    versions: ALL,
    rewrites: [],
    summary: 'Sherlock as itself: every version, batch prompts, signMessage.',
  },
  {
    ...HOT,
    id: 'hot',
    label: 'Hot wallet · v1 + v0',
    name: 'Phantom',
    versions: ALL,
    phantomProvider: true,
    rewrites: [],
    summary: 'Phantom or Jupiter Wallet: legacy, v0 and v1, one prompt for a batch, signMessage.',
  },
  {
    ...HOT,
    id: 'hot-rewrite',
    label: 'Hot wallet · v1 + rewrite',
    name: 'Phantom',
    versions: ALL,
    phantomProvider: true,
    rewrites: ['Changes the ComputeBudget limit and price', 'Appends a Lighthouse assertion instruction'],
    summary: 'Like the hot wallet, but it rewrites compute budget and adds a Lighthouse assertion when signing.',
  },
  {
    ...HOT,
    id: 'v0-only',
    label: 'Hot wallet · v0 only',
    name: 'Phantom',
    versions: NO_V1,
    phantomProvider: true,
    rewrites: [],
    summary: 'Declares legacy and v0 only, with signMessage: the dapp must not send v1.',
  },
  {
    ...HOT,
    id: 'v1-reject',
    label: 'Hot wallet · v1 rejected',
    name: 'Phantom',
    versions: ALL,
    rejectV1: true,
    phantomProvider: true,
    rewrites: [],
    summary: 'Declares v1 but fails v1 signing with an internal error (-32603): the dapp should fall back to v0.',
  },
  {
    ...HOT,
    id: 'ledger',
    label: 'Ledger direct',
    name: 'Ledger',
    versions: NO_V1,
    signMessage: false,
    batch: 'sequential',
    rewrites: ['Refreshes the blockhash when asked (refreshBlockhash), unless the transaction is already co-signed'],
    summary: 'Named "Ledger": legacy and v0, no signMessage, one transaction at a time, honours refreshBlockhash.',
  },
  {
    ...HOT,
    id: 'ledger-extension',
    label: 'Ledger via extension',
    name: 'Phantom',
    versions: NO_V1,
    signMessage: false,
    batch: 'sequential',
    phantomProvider: true,
    rewrites: [],
    summary: 'Phantom with a Ledger: legacy and v0, no signMessage, one at a time, ignores refreshBlockhash.',
  },
  {
    ...HOT,
    id: 'squads',
    label: 'SquadsX multisig',
    name: 'SquadsX',
    versions: NO_V1,
    signMessage: false,
    ephemeralSigners: true,
    batch: 'reject',
    rewrites: ['Wraps the transaction into a multisig proposal (vault transaction + proposal), broadcast by the dapp'],
    summary: 'Exposes fuse:getEphemeralSigners, legacy and v0, no signMessage, refuses batches.',
  },
  {
    ...HOT,
    id: 'fireblocks',
    label: 'Fireblocks (WalletConnect)',
    name: 'Fireblocks',
    versions: NO_V1,
    signMessage: false,
    batch: 'reject',
    standard: false,
    walletConnect: true,
    rewrites: ['Prepends SystemProgram advanceNonceAccount and uses the nonce as blockhash'],
    summary: 'A WalletConnect peer named "Fireblocks" (durable nonce mode in the dapp). Pair it from the panel.',
  },
  {
    ...HOT,
    id: 'privy',
    label: 'Privy embedded',
    name: 'Privy Wallet',
    versions: ALL,
    autoSign: true,
    rewrites: [],
    summary: 'Named "Privy Wallet": answers at once, without waiting for an approval.',
  },
  {
    ...HOT,
    id: 'legacy-adapter',
    label: 'Legacy adapter only',
    name: 'Phantom',
    versions: NO_V1,
    standard: false,
    phantomProvider: true,
    rewrites: [],
    summary: 'No Wallet Standard wallet: only window.phantom.solana, signing web3.js transactions (v0, no v1 bytes).',
  },
];

export const profileById = (id: string | undefined) => PROFILES.find((p) => p.id === id) ?? PROFILES[0];

// How a sign request is answered once the inspector is closed (or at once, for auto-signers).
export type ResponseKind = 'reject' | 'error' | 'hang';

export type WalletSettings = {
  profile: ProfileId;
  // Overrides the profile's wallet name; empty keeps it.
  name: string;
  // Extra wait before answering, e.g. to let a blockhash expire.
  delayMs: number;
  response: ResponseKind;
};

export const DEFAULT_SETTINGS: WalletSettings = { profile: 'sherlock', name: '', delayMs: 0, response: 'reject' };

export const SETTINGS_KEY = 'walletProfile';
export const SETTINGS_ATTRIBUTE = 'data-sherlock-wallet';

export function parseSettings(value: unknown): WalletSettings {
  const v = (value && typeof value === 'object' ? value : {}) as Partial<WalletSettings>;
  return {
    profile: profileById(v.profile).id,
    name: typeof v.name === 'string' ? v.name.slice(0, 64) : '',
    delayMs: Number.isFinite(v.delayMs) ? Math.min(Math.max(0, Number(v.delayMs)), 600_000) : 0,
    response: v.response === 'error' || v.response === 'hang' ? v.response : 'reject',
  };
}

export async function getWalletSettings(): Promise<WalletSettings> {
  try {
    return parseSettings((await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY]);
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export const setWalletSettings = (settings: WalletSettings) =>
  chrome.storage.local.set({ [SETTINGS_KEY]: parseSettings(settings) });

export const walletName = (settings: WalletSettings) => settings.name.trim() || profileById(settings.profile).name;

// What the inspector is told about the wallet that sent a request.
export type WalletContext = {
  profile: ProfileId;
  name: string;
  // Ledger: the dapp asked for a fresh blockhash; and whether the transaction already carries another signature.
  refreshBlockhash?: boolean;
  coSigned?: boolean;
  // Sequential signers show one transaction of the batch at a time.
  index?: number;
  total?: number;
};

// The page sends this with each request: keep only known fields of the right types.
export function sanitizeWalletContext(value: unknown): WalletContext | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  const int = (n: unknown) =>
    Number.isInteger(n) && (n as number) >= 0 && (n as number) < 1000 ? (n as number) : undefined;
  return {
    profile: profileById(typeof v.profile === 'string' ? v.profile : undefined).id,
    name: typeof v.name === 'string' ? v.name.slice(0, 64) : '',
    ...(typeof v.refreshBlockhash === 'boolean' ? { refreshBlockhash: v.refreshBlockhash } : {}),
    ...(typeof v.coSigned === 'boolean' ? { coSigned: v.coSigned } : {}),
    ...(int(v.index) !== undefined && int(v.total) !== undefined ? { index: int(v.index), total: int(v.total) } : {}),
  };
}
