import { SOLANA_CHAINS, type SolanaChain } from '@solana/wallet-standard-chains';
import type {
  SolanaSignAndSendAllTransactionsFeature,
  SolanaSignAndSendAllTransactionsMethod,
  SolanaSignAndSendTransactionFeature,
  SolanaSignAndSendTransactionInput,
  SolanaSignAndSendTransactionMethod,
  SolanaSignMessageFeature,
  SolanaSignMessageMethod,
  SolanaSignTransactionFeature,
  SolanaSignTransactionInput,
  SolanaSignTransactionMethod,
} from '@solana/wallet-standard-features';
import type {
  StandardConnectFeature,
  StandardConnectMethod,
  StandardDisconnectFeature,
  StandardDisconnectMethod,
  StandardEventsFeature,
  StandardEventsListeners,
  StandardEventsNames,
  StandardEventsOnMethod,
  Wallet,
  WalletAccount,
} from '@wallet-standard/core';
import { base58Encode } from '../messages/bytes';
import type { RPC } from '../messages';
import {
  DEFAULT_SETTINGS,
  profileById,
  walletName,
  type TxVersionName,
  type WalletContext,
  type WalletProfile,
  type WalletSettings,
} from '../utils/profiles';
import { ICON } from './Icon';

export class SolanaWalletAccount implements WalletAccount {
  readonly #publicKey: Uint8Array;

  get address() {
    return base58Encode(this.publicKey);
  }

  get publicKey() {
    return this.#publicKey.slice();
  }

  get chains() {
    return SOLANA_CHAINS;
  }

  get features() {
    return FEATURES;
  }

  constructor(publicKey: Uint8Array) {
    if (new.target === SolanaWalletAccount) {
      Object.freeze(this);
    }

    this.#publicKey = publicKey;
  }
}

const FEATURES = [
  'solana:signTransaction',
  'solana:signAndSendTransaction',
  'solana:signAndSendAllTransactions',
  'solana:signMessage',
] as const;

const REJECTED = 'The user rejected the request.';

// EIP-1193 / JSON-RPC codes, which dapps read from `error.code` to tell a rejection from a failure.
const USER_REJECTED = 4001;
const UNSUPPORTED_METHOD = 4200;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

const walletError = (code: number, message: string) => Object.assign(new Error(message), { code });

type EphemeralSignersFeature = {
  'fuse:getEphemeralSigners': { getEphemeralSigners: (count: number) => Promise<string[]> };
};

// The version of a serialized transaction: v1 messages start with 0x81 (signatures follow them);
// legacy and v0 start with the signature count, and v0 sets the high bit of the message's first byte.
function transactionVersion(bytes: Uint8Array): TxVersionName | undefined {
  if (bytes[0] === 0x81) return 1;
  const signatures = bytes[0];
  if (signatures === undefined || signatures >= 0x80) return undefined;
  const prefix = bytes[1 + 64 * signatures];
  if (prefix === undefined) return undefined;
  return prefix & 0x80 ? ((prefix & 0x7f) as TxVersionName) : 'legacy';
}

// Whether any signature slot is filled (legacy and v0 only), e.g. a co-signer already signed.
function hasSignature(bytes: Uint8Array): boolean {
  const signatures = bytes[0];
  if (signatures === undefined || signatures >= 0x80) return false;
  return bytes.subarray(1, 1 + 64 * signatures).some((b) => b !== 0);
}

// Identifies one dapp request across service worker restarts (see the content script).
const requestKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

let instance = 0;

export class SherlockWallet implements Wallet {
  #name = 'Sherlock Wallet';
  #settings: WalletSettings;
  #profile: WalletProfile;
  // source https://www.svgrepo.com/svg/323223/sherlock-holmes, license https://www.svgrepo.com/page/licensing#CC%20Attribution, encoded to base64
  #icon = ICON;
  #accounts: SolanaWalletAccount[] = [];
  instance: number = 0;

  readonly #listeners: {
    [E in StandardEventsNames]?: StandardEventsListeners[E][];
  } = {};

  #rpc: RPC;

  get version() {
    return '1.0.0' as const;
  }

  get name() {
    return this.#name;
  }

  get icon() {
    return this.#icon;
  }

  get chains() {
    return SOLANA_CHAINS;
  }

  // Built from the wallet profile: which versions it declares, whether it can sign messages,
  // whether it exposes multisig ephemeral signers (see utils/profiles.ts).
  get features(): StandardConnectFeature &
    StandardDisconnectFeature &
    StandardEventsFeature &
    SolanaSignTransactionFeature &
    Partial<SolanaSignAndSendTransactionFeature & SolanaSignAndSendAllTransactionsFeature & SolanaSignMessageFeature> &
    Partial<EphemeralSignersFeature> {
    const versions = this.#profile.versions;
    return {
      'standard:connect': {
        version: '1.0.0',
        connect: this.#connect,
      },
      'standard:disconnect': {
        version: '1.0.0',
        disconnect: this.#disconnect,
      },
      'standard:events': {
        version: '1.0.0',
        on: this.#on,
      },
      'solana:signTransaction': {
        version: '1.0.0',
        supportedTransactionVersions: versions,
        signTransaction: this.#signTransaction,
      },
      // A multisig never sends: the dapp broadcasts the proposal itself.
      ...(this.#profile.id === 'squads'
        ? {}
        : {
            'solana:signAndSendTransaction': {
              version: '1.0.0',
              supportedTransactionVersions: versions,
              signAndSendTransaction: this.#signAndSendTransaction,
            },
            'solana:signAndSendAllTransactions': {
              version: '1.0.0',
              supportedTransactionVersions: versions,
              signAndSendAllTransactions: this.#signAndSendAllTransactions,
            },
          }),
      ...(this.#profile.signMessage
        ? { 'solana:signMessage': { version: '1.1.0', signMessage: this.#signMessage } }
        : {}),
      ...(this.#profile.ephemeralSigners
        ? { 'fuse:getEphemeralSigners': { getEphemeralSigners: this.#getEphemeralSigners } }
        : {}),
    } as any;
  }

  get accounts() {
    return this.#accounts;
  }

  constructor(rpc: RPC, settings: WalletSettings = DEFAULT_SETTINGS) {
    this.#settings = settings;
    this.#profile = profileById(settings.profile);
    this.#name = walletName(settings);
    if (new.target === SherlockWallet) {
      this.instance = instance;
      instance++;
      Object.freeze(this);
    }

    rpc.exposeMethod('changeAccounts', async (params) => {
      const accounts = params as { publicKey: Uint8Array }[];

      this.#accounts = accounts.map(({ publicKey }) => new SolanaWalletAccount(publicKey));
      this.#emit('change', { accounts: this.accounts });
    });

    this.#rpc = rpc;
  }

  // `silent` is how dapps reconnect on page load: Sherlock answers it from the sites already
  // approved, without opening a window, and returns no accounts otherwise.
  #connect: StandardConnectMethod = async ({ silent } = {}) => {
    const accounts = (await this.#rpc.callMethod('connect', [{ key: requestKey(), silent: !!silent }])) as
      { publicKey: Uint8Array }[] | null;

    if (accounts === null) {
      if (silent) return { accounts: [] };
      throw new Error(REJECTED);
    }

    this.#accounts = accounts.map(({ publicKey }) => new SolanaWalletAccount(publicKey));

    this.#emit('change', { accounts: this.accounts });

    return {
      accounts: this.accounts,
    };
  };

  #disconnect: StandardDisconnectMethod = async () => {
    this.#accounts = [];
    this.#emit('change', { accounts: this.accounts });
    await this.#rpc.callMethod('disconnect');
  };

  // Sherlock holds no keys: every request opens the inspector, then gets the profile's answer
  // (a rejection by default). The profile decides what fails before that: v1 for a wallet that
  // rejects it, batches for a multisig, versions the wallet does not declare.
  async #inspectTransactions(
    method: 'signTransaction' | 'signAndSendTransaction',
    inputs: readonly (SolanaSignTransactionInput | SolanaSignAndSendTransactionInput)[]
  ): Promise<never> {
    if (!inputs.length) throw new Error('no transactions');
    for (const { chain } of inputs) {
      if (chain && !this.chains.includes(chain as SolanaChain)) throw new Error('invalid chain');
    }
    const profile = this.#profile;
    const versions = inputs.map((i) => transactionVersion(i.transaction));
    if (profile.rejectV1 && versions.includes(1)) {
      throw walletError(INTERNAL_ERROR, 'Internal error: transaction version 1 is not supported by the signer');
    }
    const undeclared = versions.find((v) => v !== undefined && !profile.versions.includes(v));
    if (undeclared !== undefined) {
      throw walletError(INVALID_PARAMS, `${this.#name} does not support transaction version ${undeclared}`);
    }
    if (inputs.length > 1 && profile.batch === 'reject') {
      throw walletError(UNSUPPORTED_METHOD, `${this.#name} cannot sign several transactions at once`);
    }

    const context = (input: SolanaSignTransactionInput, index?: number): WalletContext => ({
      profile: profile.id,
      name: this.#name,
      ...(profile.id === 'ledger'
        ? {
            refreshBlockhash:
              (input as { options?: { refreshBlockhash?: boolean } }).options?.refreshBlockhash === true,
            coSigned: hasSignature(input.transaction),
          }
        : {}),
      ...(index !== undefined ? { index, total: inputs.length } : {}),
    });
    const inspect = (batch: readonly SolanaSignTransactionInput[], wallet: WalletContext) =>
      this.#rpc.callMethod('inspectTransactions', [
        {
          method,
          address: batch[0].account.address,
          chain: batch[0].chain,
          key: requestKey(),
          transactions: batch.map((i) => i.transaction),
          wallet,
        },
      ]);

    // A Ledger shows one transaction at a time; rejecting it ends the batch, so only the first is shown.
    const shown = profile.batch === 'sequential' ? [inputs[0]] : inputs;
    const request = inspect(
      shown,
      context(inputs[0], profile.batch === 'sequential' && inputs.length > 1 ? 0 : undefined)
    );
    if (!profile.autoSign) await request;
    return this.#answer();
  }

  // The answer a sign request gets: after the configured delay, a user rejection (4001), an
  // internal wallet error (-32603), or no answer at all.
  async #answer(): Promise<never> {
    const { delayMs, response } = this.#settings;
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    if (response === 'hang') return new Promise<never>(() => undefined);
    if (response === 'error') throw walletError(INTERNAL_ERROR, 'Internal JSON-RPC error.');
    throw walletError(USER_REJECTED, REJECTED);
  }

  #signTransaction: SolanaSignTransactionMethod = async (...inputs) =>
    this.#inspectTransactions('signTransaction', inputs);

  #signAndSendTransaction: SolanaSignAndSendTransactionMethod = async (...inputs) =>
    this.#inspectTransactions('signAndSendTransaction', inputs);

  #signAndSendAllTransactions: SolanaSignAndSendAllTransactionsMethod = async (inputs) =>
    this.#inspectTransactions('signAndSendTransaction', inputs);

  #signMessage: SolanaSignMessageMethod = async (...inputs) => {
    const [{ account, message }] = inputs;
    const request = this.#rpc.callMethod('inspectMessage', [
      { address: account.address, message, key: requestKey(), wallet: { profile: this.#profile.id, name: this.#name } },
    ]);
    if (!this.#profile.autoSign) await request;
    return this.#answer();
  };

  // SquadsX/Fuse: addresses the multisig program signs for when the proposal executes. Random
  // ones here, since nothing ever executes.
  #getEphemeralSigners = async (count: number): Promise<string[]> =>
    Array.from({ length: Math.max(0, Math.min(Number(count) || 0, 16)) }, () =>
      base58Encode(crypto.getRandomValues(new Uint8Array(32)))
    );

  #on: StandardEventsOnMethod = (event, listener) => {
    this.#listeners[event]?.push(listener) || (this.#listeners[event] = [listener]);
    return (): void => this.#off(event, listener);
  };

  #emit<E extends StandardEventsNames>(event: E, ...args: Parameters<StandardEventsListeners[E]>): void {
    // eslint-disable-next-line prefer-spread
    this.#listeners[event]?.forEach((listener) => listener.apply(null, args));
  }

  #off<E extends StandardEventsNames>(event: E, listener: StandardEventsListeners[E]): void {
    this.#listeners[event] = this.#listeners[event]?.filter((existingListener) => listener !== existingListener);
  }
}
