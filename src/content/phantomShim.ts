// The legacy injected provider Phantom exposes as `window.phantom.solana` (and `window.solana`).
// Dapps that detect Phantom with `isPhantom`, or talk to it directly instead of through the wallet
// standard, get this object. Every call goes to the same SherlockWallet: connect asks for approval
// as usual, and every sign request opens the inspector and is then rejected. Nothing is ever signed.
import type {
  SolanaSignAndSendTransactionFeature,
  SolanaSignMessageFeature,
  SolanaSignTransactionFeature,
} from '@solana/wallet-standard-features';
import type {
  StandardConnectFeature,
  StandardDisconnectFeature,
  StandardEventsFeature,
  WalletAccount,
} from '@wallet-standard/core';
import { base58Decode } from '../messages/bytes';
import type { SherlockWallet } from './SherlockWallet';

type Listener = (...args: unknown[]) => void;

/** Enough of @solana/web3.js PublicKey for what dapps and the wallet adapter call on it. */
function publicKeyLike(account: WalletAccount) {
  const bytes = Uint8Array.from(account.publicKey);
  return {
    toBase58: () => account.address,
    toString: () => account.address,
    toJSON: () => account.address,
    toBytes: () => bytes.slice(),
    toBuffer: () => bytes.slice(),
    equals: (other: { toBase58?: () => string } | null) => !!other?.toBase58 && other.toBase58() === account.address,
  };
}

/** A web3.js Transaction / VersionedTransaction, or raw bytes, to wire bytes (unsigned is fine). */
function transactionBytes(tx: unknown): Uint8Array {
  if (tx instanceof Uint8Array) return tx;
  const t = tx as { serialize?: (config?: unknown) => Uint8Array };
  if (typeof t?.serialize === 'function') {
    // Legacy Transaction.serialize refuses missing signatures unless told otherwise;
    // VersionedTransaction.serialize ignores the argument.
    return Uint8Array.from(t.serialize({ requireAllSignatures: false, verifySignatures: false }));
  }
  throw new Error('unsupported transaction object');
}

export function createPhantomProvider(wallet: SherlockWallet) {
  const features = wallet.features as StandardConnectFeature &
    StandardDisconnectFeature &
    StandardEventsFeature &
    SolanaSignTransactionFeature &
    SolanaSignAndSendTransactionFeature &
    SolanaSignMessageFeature;
  const listeners = new Map<string, Set<Listener>>();
  const emit = (event: string, ...args: unknown[]) => listeners.get(event)?.forEach((l) => l(...args));
  const account = () => wallet.accounts[0];
  const requireAccount = () => {
    const a = account();
    if (!a) throw new Error('Wallet not connected');
    return a;
  };
  const chain = 'solana:mainnet' as const;

  features['standard:events'].on('change', ({ accounts }) => {
    if (!accounts) return;
    const a = accounts[0];
    emit('accountChanged', a ? publicKeyLike(a) : null);
  });

  const provider = {
    isPhantom: true,
    get isConnected() {
      return !!account();
    },
    get publicKey() {
      const a = account();
      return a ? publicKeyLike(a) : null;
    },
    async connect(options?: { onlyIfTrusted?: boolean }) {
      const { accounts } = await features['standard:connect'].connect({ silent: !!options?.onlyIfTrusted });
      if (!accounts.length) throw new Error('User rejected the request.');
      const publicKey = publicKeyLike(accounts[0]);
      emit('connect', publicKey);
      return { publicKey };
    },
    async disconnect() {
      await features['standard:disconnect'].disconnect();
      emit('disconnect');
    },
    async signTransaction(tx: unknown) {
      return features['solana:signTransaction'].signTransaction({
        account: requireAccount(),
        transaction: transactionBytes(tx),
        chain,
      });
    },
    async signAllTransactions(txs: unknown[]) {
      const a = requireAccount();
      return features['solana:signTransaction'].signTransaction(
        ...txs.map((tx) => ({ account: a, transaction: transactionBytes(tx), chain }))
      );
    },
    async signAndSendTransaction(tx: unknown) {
      return features['solana:signAndSendTransaction'].signAndSendTransaction({
        account: requireAccount(),
        transaction: transactionBytes(tx),
        chain,
      });
    },
    async signAndSendAllTransactions(txs: unknown[]) {
      const a = requireAccount();
      return features['solana:signAndSendTransaction'].signAndSendTransaction(
        ...txs.map((tx) => ({ account: a, transaction: transactionBytes(tx), chain }))
      );
    },
    async signMessage(message: Uint8Array) {
      // Ledger-backed profiles have no signMessage, like Phantom with a Ledger.
      const feature = features['solana:signMessage'] as SolanaSignMessageFeature['solana:signMessage'] | undefined;
      if (!feature) throw Object.assign(new Error('This wallet cannot sign messages'), { code: 4200 });
      return feature.signMessage({ account: requireAccount(), message: Uint8Array.from(message) });
    },
    // Phantom's generic entry point; transactions and messages arrive base58-encoded.
    async request({ method, params }: { method: string; params?: Record<string, unknown> }) {
      const b58 = (v: unknown) => (typeof v === 'string' ? base58Decode(v) : (v as Uint8Array));
      switch (method) {
        case 'connect':
          return provider.connect(params as { onlyIfTrusted?: boolean });
        case 'disconnect':
          return provider.disconnect();
        case 'signTransaction':
          return provider.signTransaction(b58(params?.message));
        case 'signAllTransactions':
          return provider.signAllTransactions(((params?.messages as unknown[]) ?? []).map(b58));
        case 'signAndSendTransaction':
          return provider.signAndSendTransaction(b58(params?.message));
        case 'signMessage':
          return provider.signMessage(b58(params?.message));
        default:
          throw new Error(`Sherlock (posing as Phantom) does not support ${method}`);
      }
    },
    on(event: string, listener: Listener) {
      (listeners.get(event) ?? listeners.set(event, new Set()).get(event)!).add(listener);
      return provider;
    },
    off(event: string, listener: Listener) {
      listeners.get(event)?.delete(listener);
      return provider;
    },
    removeListener(event: string, listener: Listener) {
      return provider.off(event, listener);
    },
    removeAllListeners(event?: string) {
      if (event) listeners.delete(event);
      else listeners.clear();
      return provider;
    },
  };
  return provider;
}

/** Installs the provider unless a real Phantom already did (then it leaves it alone and warns). */
export function installPhantomProvider(wallet: SherlockWallet) {
  const w = window as unknown as { phantom?: { solana?: unknown }; solana?: unknown };
  if (w.phantom?.solana) {
    console.warn(
      '[Sherlock] window.phantom already exists: disable the Phantom extension to let Sherlock pose as Phantom'
    );
    return;
  }
  const solana = createPhantomProvider(wallet);
  Object.defineProperty(window, 'phantom', { value: Object.freeze({ solana }), configurable: false, writable: false });
  if (!w.solana) Object.defineProperty(window, 'solana', { value: solana, configurable: false, writable: false });
}
