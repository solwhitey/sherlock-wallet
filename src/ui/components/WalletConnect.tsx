import type { FC } from 'react';
import React, { useEffect, useState } from 'react';
import { getWalletSettings, profileById } from '../../utils/profiles';
import { shortAddress } from '../inspect/format';
import { Button } from '../kit/kit';
import { currentSurface } from '../view';
import type { WcState } from '../walletconnect';

// The WalletConnect side of the Fireblocks profile: project ID, pairing from a wc: link, sessions.
// The SDK is loaded only here and by `startWalletConnect`, never in other profiles.

const PROJECT_ID_KEY = 'walletConnectProjectId';
const load = () => import('../walletconnect');

async function getProjectId(): Promise<string> {
  return ((await chrome.storage.local.get(PROJECT_ID_KEY))[PROJECT_ID_KEY] as string | undefined) ?? '';
}

// Called when the side panel starts: resumes the sessions so the dapp's requests reach Sherlock.
export async function startWalletConnect() {
  const [settings, projectId] = await Promise.all([getWalletSettings(), getProjectId()]);
  if (!profileById(settings.profile).walletConnect || !projectId) return;
  const wc = await load();
  await wc.start(projectId).catch(() => undefined);
}

export const WalletConnectCard: FC = () => {
  const [projectId, setProjectId] = useState<string>();
  const [draftId, setDraftId] = useState('');
  const [uri, setUri] = useState('');
  const [state, setState] = useState<WcState>({ status: 'off', sessions: [] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const inPanel = currentSurface() === 'panel';

  useEffect(() => {
    getProjectId().then((id) => {
      setProjectId(id);
      setDraftId(id);
    });
    let unsubscribe: (() => void) | undefined;
    load().then((wc) => {
      unsubscribe = wc.subscribe(setState);
    });
    return () => unsubscribe?.();
  }, []);

  if (projectId === undefined) return null;
  const shownError = error ?? state.error;

  return (
    <div className="mt-5 rounded-2xl border border-line p-4">
      <div className="text-sm font-semibold">WalletConnect</div>
      <p className="mb-3 mt-0.5 text-xs text-ink-2">
        In the dapp, pick WalletConnect, copy its link, paste it here. Sherlock joins as this profile’s name with the
        address you view as.
      </p>
      {!inPanel ? (
        <p className="mb-3 text-xs text-warn">Open Sherlock in the side panel: it stays connected only there.</p>
      ) : null}
      <form
        className="flex gap-2"
        onSubmit={async (e) => {
          e.preventDefault();
          await chrome.storage.local.set({ [PROJECT_ID_KEY]: draftId.trim() });
          setProjectId(draftId.trim());
        }}
      >
        <input
          className="field mono text-xs"
          placeholder="Reown project ID (cloud.reown.com)"
          value={draftId}
          onChange={(e) => setDraftId(e.target.value)}
        />
        <Button type="submit" kind="dark" disabled={draftId.trim() === projectId}>
          Save
        </Button>
      </form>
      <form
        className="mt-2 flex gap-2"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(undefined);
          try {
            await (await load()).pair(projectId, uri);
            setUri('');
          } catch (err) {
            setError((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <input
          className="field mono text-xs"
          placeholder="wc:…"
          value={uri}
          onChange={(e) => setUri(e.target.value)}
          disabled={!projectId}
        />
        <Button type="submit" kind="dark" disabled={!projectId || !uri.trim() || busy}>
          {busy ? 'Pairing…' : 'Pair'}
        </Button>
      </form>
      {shownError ? <p className="mt-2 text-xs text-neg">{shownError}</p> : null}
      {state.sessions.length ? (
        <div className="mt-3 space-y-2">
          {state.sessions.map((s) => (
            <div key={s.topic} className="flex items-center gap-2 text-xs">
              <div className="min-w-0 flex-1">
                <div className="truncate font-semibold">{s.peer || s.url}</div>
                <div className="mono truncate text-ink-2">
                  {s.url.replace(/^https?:\/\//, '')} · {shortAddress(s.account)}
                </div>
              </div>
              <Button kind="outline" onClick={async () => (await load()).disconnect(s.topic)}>
                Disconnect
              </Button>
            </div>
          ))}
        </div>
      ) : state.status === 'ready' ? (
        <p className="mt-2 text-xs text-ink-2">No session yet.</p>
      ) : null}
    </div>
  );
};
