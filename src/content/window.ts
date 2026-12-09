import { registerWallet } from '@wallet-standard/core';
import { createRPC, createWindowTransport } from '../messages';
import { parseSettings, profileById, SETTINGS_ATTRIBUTE } from '../utils/profiles';
import { installPhantomProvider } from './phantomShim';
import { SherlockWallet } from './SherlockWallet';

// Read while this script runs: the content script put the wallet profile on our own <script> tag
// (still in the DOM until it has loaded; currentScript first, the attribute selector as fallback).
const tag =
  (document.currentScript as HTMLScriptElement | null) ?? document.querySelector(`script[${SETTINGS_ATTRIBUTE}]`);
let raw: unknown;
try {
  raw = JSON.parse(tag?.getAttribute(SETTINGS_ATTRIBUTE) ?? 'null');
} catch {
  raw = null;
}
const settings = parseSettings(raw);
const profile = profileById(settings.profile);

function register(): void {
  const transport = createWindowTransport(window);
  const rpc = createRPC(transport);
  const wallet = new SherlockWallet(rpc, settings);
  if (profile.phantomProvider) installPhantomProvider(wallet);
  // WalletConnect peers (Fireblocks) and legacy-adapter-only wallets are not injected wallets.
  if (profile.standard) registerWallet(wallet);
}

register();
