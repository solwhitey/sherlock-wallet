// Sherlock as a WalletConnect wallet, for wallets that reach dapps only through WalletConnect, like
// Fireblocks: dapps recognise them by the peer name in the session metadata, so Sherlock pairs with
// the dapp under that name (the "Fireblocks" profile, or the name set in Settings).
//
// It runs in the side panel, which keeps it alive while open: copy the wc: link from the dapp's
// WalletConnect modal and paste it here. Sessions survive reopening the panel (WalletConnect keeps
// them in IndexedDB). Like every other path, requests open the inspector and are never signed.
//
// Loaded on demand (it pulls in the WalletConnect SDK), only by the Fireblocks profile.
import SignClient from '@walletconnect/sign-client';
import type { SessionTypes } from '@walletconnect/types';
import { buildApprovedNamespaces, getSdkError } from '@walletconnect/utils';
import { base58Encode, fromBase64, toBase64 } from '../messages/bytes';
import { getWalletSettings, walletName, type WalletContext } from '../utils/profiles';
import { rpc } from './rpc';

// Solana mainnet as WalletConnect names it (genesis hash prefix), and the legacy id some dapps still use.
const CHAINS = ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'solana:4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZ'];
const METHODS = [
  'solana_signTransaction',
  'solana_signAllTransactions',
  'solana_signAndSendTransaction',
  'solana_signMessage',
];

export type WcSession = { topic: string; peer: string; url: string; account: string; expiry: number };
export type WcState = { status: 'off' | 'starting' | 'ready' | 'error'; error?: string; sessions: WcSession[] };

let client: SignClient | undefined;
let starting: Promise<SignClient> | undefined;
let state: WcState = { status: 'off', sessions: [] };
const listeners = new Set<(s: WcState) => void>();

const setState = (patch: Partial<WcState>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l(state));
};

export function subscribe(listener: (s: WcState) => void) {
  listeners.add(listener);
  listener(state);
  return () => {
    listeners.delete(listener);
  };
}

const listSessions = (c: SignClient): WcSession[] =>
  c.session.getAll().map((s: SessionTypes.Struct) => ({
    topic: s.topic,
    peer: s.peer.metadata.name,
    url: s.peer.metadata.url,
    account: Object.values(s.namespaces)[0]?.accounts[0]?.split(':')[2] ?? '',
    expiry: s.expiry * 1000,
  }));

async function viewingAddress(): Promise<string> {
  const connected = (await rpc.callMethod('connectedAccounts')) as { publicKey: Uint8Array }[] | undefined;
  const first = connected?.[0];
  if (!first) throw new Error('Pick the address to view as on the home screen first');
  return base58Encode(Uint8Array.from(first.publicKey));
}

export async function start(projectId: string): Promise<SignClient> {
  if (client) return client;
  if (starting) return starting;
  setState({ status: 'starting', error: undefined });
  starting = (async () => {
    const settings = await getWalletSettings();
    const c = await SignClient.init({
      projectId,
      metadata: {
        name: walletName(settings),
        description: 'Sherlock wallet profile (watch-only, never signs)',
        url: 'https://github.com/solwhitey/sherlock-wallet',
        icons: [],
      },
    });
    c.on('session_proposal', (proposal) =>
      onProposal(c, proposal).catch((e) => setState({ error: (e as Error).message }))
    );
    c.on('session_request', (event) => onRequest(c, event).catch((e) => setState({ error: (e as Error).message })));
    c.on('session_delete', () => setState({ sessions: listSessions(c) }));
    c.on('session_expire', () => setState({ sessions: listSessions(c) }));
    client = c;
    setState({ status: 'ready', sessions: listSessions(c) });
    return c;
  })();
  try {
    return await starting;
  } catch (e) {
    setState({ status: 'error', error: (e as Error).message });
    throw e;
  } finally {
    starting = undefined;
  }
}

export async function pair(projectId: string, uri: string) {
  if (!/^wc:/.test(uri.trim())) throw new Error('Paste the wc: link from the dapp’s WalletConnect modal');
  setState({ error: undefined });
  const c = await start(projectId);
  await c.core.pairing.pair({ uri: uri.trim() });
}

export async function disconnect(topic: string) {
  if (!client) return;
  await client.disconnect({ topic, reason: getSdkError('USER_DISCONNECTED') });
  setState({ sessions: listSessions(client) });
}

// The dapp asked to connect: approve with the address Sherlock is viewing as, offering every
// Solana method it asked for (the profile decides at request time what each one does).
async function onProposal(c: SignClient, proposal: { id: number; params: any }) {
  const { params } = proposal;
  try {
    const address = await viewingAddress();
    const requested = [
      ...Object.values(params.requiredNamespaces ?? {}),
      ...Object.values(params.optionalNamespaces ?? {}),
    ] as { methods?: string[]; chains?: string[] }[];
    const methods = [...new Set([...METHODS, ...requested.flatMap((n) => n.methods ?? [])])].filter((m) =>
      m.startsWith('solana_')
    );
    const namespaces = buildApprovedNamespaces({
      proposal: params,
      supportedNamespaces: {
        solana: { chains: CHAINS, methods, events: [], accounts: CHAINS.map((chain) => `${chain}:${address}`) },
      },
    });
    const { acknowledged } = await c.approve({ id: proposal.id, namespaces });
    await acknowledged();
    setState({ sessions: listSessions(c) });
  } catch (e) {
    await c.reject({ id: proposal.id, reason: getSdkError('UNSUPPORTED_CHAINS') });
    throw e;
  }
}

const wcError = (code: number, message: string) => ({ code, message });

async function onRequest(c: SignClient, event: { topic: string; id: number; params: any }) {
  const { topic, id, params } = event;
  const { method, params: args } = params.request as { method: string; params: any };
  const session = c.session.get(topic);
  const respondError = (error: { code: number; message: string }) =>
    c.respond({ topic, response: { id, jsonrpc: '2.0', error } });
  const settings = await getWalletSettings();
  const name = walletName(settings);
  const wallet: WalletContext = { profile: settings.profile, name };
  const address = Object.values(session.namespaces)[0]?.accounts[0]?.split(':')[2] ?? '';
  const origin = session.peer.metadata.url;

  let transactions: string[] | undefined;
  let message: string | undefined;
  switch (method) {
    case 'solana_signTransaction':
    case 'solana_signAndSendTransaction':
      transactions = [String(args?.transaction ?? '')];
      break;
    case 'solana_signAllTransactions': {
      const all = (args?.transactions ?? []) as string[];
      // Fireblocks signs one transaction per request.
      if (all.length > 1) return respondError(wcError(4200, `${name} cannot sign several transactions at once`));
      transactions = all.map(String);
      break;
    }
    case 'solana_signMessage':
      // Fireblocks has no message signing.
      return respondError(wcError(4200, `${name} cannot sign messages`));
    default:
      return respondError(getSdkError('UNSUPPORTED_METHODS'));
  }
  try {
    // Check the payload decodes before showing it.
    transactions.forEach((t) => fromBase64(t));
  } catch {
    return respondError(wcError(-32602, 'Invalid transaction encoding'));
  }

  await rpc.callMethod('inspectWalletConnect', [
    {
      method: method === 'solana_signAndSendTransaction' ? 'signAndSendTransaction' : 'signTransaction',
      address,
      origin,
      transactions: transactions.map((t) => toBase64(fromBase64(t))),
      message,
      wallet,
    },
  ]);
  if (settings.delayMs > 0) await new Promise((r) => setTimeout(r, settings.delayMs));
  if (settings.response === 'hang') return;
  return respondError(
    settings.response === 'error' ? wcError(-32603, 'Internal JSON-RPC error.') : getSdkError('USER_REJECTED')
  );
}
