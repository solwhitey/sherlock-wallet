// Wallet profiles end-to-end test: Chrome for Testing with the built extension (build/), driven over
// CDP against a local wallet-standard page. For each profile it checks what the dapp sees (name,
// versions, features, window.phantom) and how sign requests are answered (immediate errors, the
// inspector and its wallet strip, delays, auto-sign, no answer). The RPC is pinned to a dead local
// port: nothing reaches a public RPC. WalletConnect pairing (Fireblocks) needs a Reown project and a
// dapp, so only its settings card is checked here.
//
//   pnpm build
//   NODE_PATH=<dir containing playwright-core> CHROME=<path to Chrome for Testing> node scripts/e2e/profiles.cjs
const { chromium } = require('playwright-core');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const BUILD = path.join(__dirname, '..', '..', 'build');
const CHROME =
  process.env.CHROME ||
  path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1254/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
const PORT = 5199;
const ORIGIN = `http://localhost:${PORT}`;
const PAGE = `${ORIGIN}/page.html`;
const ADDRESS = '33f4xVJGEojx1UBHK9aQTeBqYL4BV5yiWFpo5r3iVBCb';
const V1 = fs.readFileSync(path.join(__dirname, 'v1-tx.b64'), 'utf8').trim();

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(s) {
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(ALPHABET.indexOf(c));
  const out = [];
  while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; }
  return Buffer.from([...Array([...s].findIndex((c) => c !== '1')).fill(0), ...out]);
}
// A minimal unsigned v0 transaction: fee payer = ADDRESS, one System transfer to itself.
function v0Tx(seed) {
  const payer = b58decode(ADDRESS);
  const msg = Buffer.concat([
    Buffer.from([0x80, 1, 0, 1, 2]), payer, Buffer.alloc(32),
    Buffer.alloc(32, seed), // blockhash
    Buffer.from([1, 1, 2, 0, 0, 12, 2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
    Buffer.from([0]), // no lookup tables
  ]);
  return Buffer.concat([Buffer.from([1]), Buffer.alloc(64), msg]).toString('base64');
}
// The same with a co-signer's signature already present (first slot non-zero).
const cosigned = (b64) => { const b = Buffer.from(b64, 'base64'); b.fill(7, 1, 65); return b.toString('base64'); };

const results = [];
const check = (name, ok, note = '') => { results.push([name, !!ok]); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${note ? '  ' + note : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const server = require('http')
    .createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(fs.readFileSync(path.join(__dirname, 'wallet-standard-page.html'))); })
    .listen(PORT, '127.0.0.1');
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sherlock-e2e-'));
  const proc = spawn(CHROME, [`--user-data-dir=${profileDir}`, `--disable-extensions-except=${BUILD}`, `--load-extension=${BUILD}`, '--remote-debugging-port=9333', '--no-first-run', '--no-default-browser-check', '--use-mock-keychain', '--password-store=basic', '--headless=new', 'about:blank'], { stdio: 'ignore' });
  try {
    let browser;
    for (let i = 0; i < 40 && !browser; i++) { try { browser = await chromium.connectOverCDP('http://127.0.0.1:9333'); } catch { await sleep(250); } }
    const ctx = browser.contexts()[0];
    const rpcHits = [];
    ctx.on('request', (q) => { if (/mainnet-beta|solana\.com/.test(q.url())) rpcHits.push(q.url()); });
    const pick = () => ctx.serviceWorkers().find((w) => /\/background\.[^/]*\.js$/.test(w.url()));
    let sw = pick();
    for (let i = 0; i < 60 && !sw; i++) { await sleep(250); sw = pick(); }
    if (!sw) throw new Error('Sherlock service worker not found');
    const extId = new URL(sw.url()).host;
    const uiPath = JSON.parse(fs.readFileSync(path.join(BUILD, 'manifest.json'))).side_panel.default_path;

    const ext = await ctx.newPage();
    await ext.goto(`chrome-extension://${extId}/manifest.json`);
    await ext.evaluate(() => localStorage.setItem('Sherlock-RPC', JSON.stringify('http://127.0.0.1:8999')));
    // Popup mode (request windows are pages the test can see), the site already approved and connected.
    await ext.evaluate(async ([a, origin]) => {
      const publicKey = Array.from(await (async () => {
        const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
        let n = 0n; for (const c of a) n = n * 58n + BigInt(ALPHABET.indexOf(c));
        const out = []; while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; } return out;
      })());
      await chrome.storage.local.set({ displayMode: 'popup', accounts: [{ label: 'test', address: a }], approvedOrigins: [origin] });
      await chrome.storage.session.set({ connectedAccounts: [{ publicKey }] });
    }, [ADDRESS, ORIGIN]);
    const setProfile = (settings) => ext.evaluate((s) => chrome.storage.local.set({ walletProfile: s }), { profile: 'sherlock', name: '', delayMs: 0, response: 'reject', ...settings });

    const page = await ctx.newPage();
    const load = async (settings) => {
      await setProfile(settings);
      await page.goto(PAGE);
      await sleep(900);
      return page.evaluate(() => {
        const w = window.__wallets[0];
        return {
          names: window.__wallets.map((x) => x.name),
          versions: w?.features['solana:signTransaction']?.supportedTransactionVersions,
          signMessage: !!w?.features['solana:signMessage'],
          signAndSend: !!w?.features['solana:signAndSendTransaction'],
          ephemeral: !!w?.features['fuse:getEphemeralSigners'],
          phantom: !!window.phantom?.solana?.isPhantom,
        };
      });
    };
    // Signs through the Wallet Standard after a silent connect; resolves with {code, message, ms} or 'SIGNED'.
    const sign = (txs, options) =>
      page.evaluate(async ([txs, options]) => {
        const w = window.__wallets[0];
        const { accounts } = await w.features['standard:connect'].connect({ silent: true });
        const t0 = Date.now();
        const inputs = txs.map((b64) => ({ account: accounts[0], chain: 'solana:mainnet', transaction: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), ...(options ? { options } : {}) }));
        try { await w.features['solana:signTransaction'].signTransaction(...inputs); return 'SIGNED'; }
        catch (e) { return { code: e.code, message: e.message, ms: Date.now() - t0 }; }
      }, [txs, options]);
    const inspectorOpens = (timeout = 8000) => ctx.waitForEvent('page', { timeout, predicate: (p) => p.url().includes('request=') || p.url().startsWith(`chrome-extension://${extId}`) }).catch(() => undefined);
    const closeInspector = async (ip) => {
      await ip.waitForLoadState();
      await ip.getByRole('button', { name: /Reject and close/ }).first().click({ timeout: 10000 }).catch(() => ip.close());
    };

    // ---- What each profile shows the dapp --------------------------------------------------------
    const expect = {
      sherlock: { names: ['Sherlock Wallet'], versions: ['legacy', 0, 1], signMessage: true, ephemeral: false, phantom: false },
      hot: { names: ['Phantom'], versions: ['legacy', 0, 1], signMessage: true, ephemeral: false, phantom: true },
      'hot-rewrite': { names: ['Phantom'], versions: ['legacy', 0, 1], signMessage: true, phantom: true },
      'v0-only': { names: ['Phantom'], versions: ['legacy', 0], signMessage: true, phantom: true },
      'v1-reject': { names: ['Phantom'], versions: ['legacy', 0, 1], signMessage: true, phantom: true },
      ledger: { names: ['Ledger'], versions: ['legacy', 0], signMessage: false, ephemeral: false, phantom: false },
      'ledger-extension': { names: ['Phantom'], versions: ['legacy', 0], signMessage: false, phantom: true },
      squads: { names: ['SquadsX'], versions: ['legacy', 0], signMessage: false, ephemeral: true, signAndSend: false, phantom: false },
      fireblocks: { names: [], phantom: false },
      privy: { names: ['Privy Wallet'], versions: ['legacy', 0, 1], signMessage: true, phantom: false },
      'legacy-adapter': { names: [], phantom: true },
    };
    for (const [profile, want] of Object.entries(expect)) {
      const got = await load({ profile });
      const bad = Object.entries(want).filter(([k, v]) => JSON.stringify(got[k]) !== JSON.stringify(v));
      check(`${profile}: exposes ${JSON.stringify(want)}`, !bad.length, bad.length ? `got ${JSON.stringify(got)}` : '');
    }
    const custom = await load({ profile: 'hot', name: 'Jupiter' });
    check('name override registers the custom name', JSON.stringify(custom.names) === '["Jupiter"]', JSON.stringify(custom.names));

    // ---- Answers that need no inspector ---------------------------------------------------------
    await load({ profile: 'v1-reject' });
    let opened = inspectorOpens(2500);
    let r = await sign([V1]);
    check('v1-reject: v1 fails at once with -32603 (dapp falls back to v0)', r.code === -32603 && !(await opened), JSON.stringify(r));

    await load({ profile: 'v0-only' });
    opened = inspectorOpens(2500);
    r = await sign([V1]);
    check('v0-only: an undeclared v1 fails at once with -32602', r.code === -32602 && !(await opened), JSON.stringify(r));

    await load({ profile: 'squads' });
    opened = inspectorOpens(2500);
    r = await sign([v0Tx(1), v0Tx(2)]);
    check('squads: a batch is refused at once (4200)', r.code === 4200 && !(await opened), JSON.stringify(r));
    const signers = await page.evaluate(() => window.__wallets[0].features['fuse:getEphemeralSigners'].getEphemeralSigners(2));
    check('squads: getEphemeralSigners(2) returns 2 addresses', Array.isArray(signers) && signers.length === 2 && signers.every((s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)), JSON.stringify(signers));

    // ---- Answers after the inspector ------------------------------------------------------------
    await load({ profile: 'ledger' });
    opened = inspectorOpens();
    let pending = sign([v0Tx(3), v0Tx(4)], { refreshBlockhash: true });
    let ip = await opened;
    await ip?.waitForLoadState();
    await sleep(1500);
    let text = ip ? await ip.evaluate(() => document.body.innerText) : '';
    check('ledger: inspector shows 1 of 2, one at a time', /Transaction 1 of 2/.test(text) && !/2 transactions/.test(text), text.match(/Wallet[^\n]*\n[^\n]*\n[^\n]*/)?.[0] ?? text.slice(0, 120));
    check('ledger: refreshBlockhash noted', /fresh blockhash/.test(text));
    if (ip) await closeInspector(ip);
    r = await pending;
    check('ledger: closing the inspector answers 4001', r.code === 4001, JSON.stringify(r));

    opened = inspectorOpens();
    pending = sign([cosigned(v0Tx(5))], { refreshBlockhash: true });
    ip = await opened; await ip?.waitForLoadState(); await sleep(1500);
    text = ip ? await ip.evaluate(() => document.body.innerText) : '';
    check('ledger: co-signed transaction keeps its blockhash', /already co-signed/.test(text));
    if (ip) await closeInspector(ip);
    await pending;

    await load({ profile: 'hot', response: 'error', delayMs: 1500 });
    opened = inspectorOpens();
    pending = sign([v0Tx(6)]);
    ip = await opened;
    text = ip ? (await ip.waitForLoadState(), await sleep(1200), await ip.evaluate(() => document.body.innerText)) : '';
    check('hot: inspector names the wallet', /Phantom/.test(text) && /Hot wallet/.test(text));
    const closedAt = Date.now();
    if (ip) await closeInspector(ip);
    r = await pending;
    const waited = Date.now() - closedAt;
    check('response "error" answers -32603', r.code === -32603, JSON.stringify(r));
    check('answer delay of 1.5 s is applied after closing', waited >= 1400, `${waited} ms`);

    await load({ profile: 'privy' });
    opened = inspectorOpens();
    r = await sign([v0Tx(7)]);
    ip = await opened;
    check('privy: answers at once, without waiting for the inspector', r.code === 4001 && r.ms < 3000 && !!ip, JSON.stringify(r));
    if (ip) await ip.close();

    await load({ profile: 'hot', response: 'hang' });
    opened = inspectorOpens();
    pending = Promise.race([sign([v0Tx(8)]), sleep(6000).then(() => 'PENDING')]);
    ip = await opened;
    if (ip) await closeInspector(ip);
    r = await pending;
    check('response "no answer" leaves the request pending', r === 'PENDING', JSON.stringify(r));

    await load({ profile: 'ledger-extension' });
    r = await page.evaluate(() => window.phantom.solana.signMessage(new Uint8Array([1])).then(() => 'SIGNED', (e) => ({ code: e.code, message: e.message })));
    check('ledger-extension: window.phantom.signMessage is refused (4200)', r.code === 4200, JSON.stringify(r));

    // ---- Fireblocks: the WalletConnect card in Settings -----------------------------------------
    await setProfile({ profile: 'fireblocks' });
    const ui = await ctx.newPage();
    await ui.goto(`chrome-extension://${extId}/${uiPath}?page`);
    await ui.getByRole('button', { name: 'Settings' }).click({ timeout: 10000 });
    await sleep(800);
    text = await ui.evaluate(() => document.body.innerText);
    check('fireblocks: Settings shows the WalletConnect pairing card', /WalletConnect/.test(text) && /Reown project ID|wc:/.test(await ui.content()));

    check('no request to a public Solana RPC', !rpcHits.length, rpcHits.slice(0, 3).join(', '));
    await browser.close().catch(() => {});
  } catch (e) {
    console.error('E2E ERROR', e);
    results.push(['run', false]);
  } finally {
    server.close();
    proc.kill('SIGKILL');
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {}
  }
  console.log(`\n${results.filter((x) => x[1]).length}/${results.length} passed`);
  process.exit(results.every((x) => x[1]) ? 0 : 1);
})();
