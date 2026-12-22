import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:https';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';

test('opening the website and installed app inherits the terminal join without pairing or redirect', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'helm-browser-join-'));
  process.env.HELM_DIR = root;
  process.env.HELM_DB = join(root, 'hub.sqlite');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const N = await import('@helm/protocol/network');
  const net = N.createNetwork({ name: 'joined laptop' });
  const { startRelay } = await import('@helm/relay');
  const hub = await startRelay({ port: 0, host: '127.0.0.1', dbFile: process.env.HELM_DB });
  const hubPort = hub.server.address().port;
  t.after(() => hub.stop());
  const bundle = await build({
    stdin: { contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Login, AddMachine } from './apps/web/src/screens/Login';
      import { DevicesView } from './apps/web/src/screens/Devices';
      import { Client } from './apps/web/src/client';
      import { loadAuthSync, saveAuth } from './apps/web/src/store';
      const root = createRoot(document.getElementById('root'));
      const show = auth => {
        saveAuth(auth);
        root.render(<div>Signed in to the joined network</div>);
        window.auth = auth;
      };
      const stored = loadAuthSync();
      if (stored) show(stored); else root.render(<Login onDone={show} />);
      const local = 'http://127.0.0.1:${hubPort}';
      window.localClient = () => {
        const c = new Client([location.origin, local], window.auth.token);
        c.relay = local;
        return c;
      };
      window.showDevices = () => root.render(<DevicesView
        client={new Client([location.origin], window.auth.token, window.auth.trust)} onBack={() => {}} />);
      window.showAdd = () => root.render(<AddMachine client={window.localClient()} />);
    `, resolveDir: process.cwd(), loader: 'tsx' },
    plugins: [{ name: 'login-test-hub', setup(b) {
      b.onLoad({ filter: /\/screens\/Login\.tsx$/ }, async ({ path }) => ({
        contents: (await readFile(path, 'utf8')).replace("'http://127.0.0.1:8787'", `'http://127.0.0.1:${hubPort}'`), loader: 'tsx',
      }));
    }}],
    bundle: true, write: false, format: 'iife', jsx: 'automatic',
  });
  const script = bundle.outputFiles[0].text;
  const key = join(root, 'key.pem'), cert = join(root, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key,
    '-out', cert, '-days', '1', '-subj', '/CN=helm.test'], { stdio: 'ignore' });
  const requests = [];
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    requests.push(req.url);
    if (req.url === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, network: net.id }));
    }
    if (req.url.startsWith('/api/')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await fetch(`http://127.0.0.1:${hubPort}${req.url}`, {
        method: req.method,
        headers: { 'content-type': 'application/json', authorization: req.headers.authorization || '',
          origin: req.headers.origin || '', 'x-helm-proof': req.headers['x-helm-proof'] || '' },
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      });
      res.writeHead(response.status, { 'content-type': 'application/json' });
      return res.end(await response.text());
    }
    if (req.url === '/app.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      return res.end(script);
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<div id="root"></div><script src="/app.js"></script>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  // localhost counts as local in Login. Use an explicit remote-looking name
  // mapped only in this isolated browser, so the real CORS bridge is exercised.
  const remoteOrigin = `https://helm.test:${server.address().port}`;
  N.describeSelf(N.loadNetwork(), { endpoints: [remoteOrigin] });
  const browser = await chromium.launch({ headless: true,
    args: ['--host-resolver-rules=MAP helm.test 127.0.0.1', '--no-proxy-server'],
    ...(process.env.HELM_TEST_CHROMIUM ? { executablePath: process.env.HELM_TEST_CHROMIUM } : {}),
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  await context.grantPermissions(['local-network-access'], { origin: remoteOrigin });
  const page = await context.newPage();
  await page.goto(remoteOrigin);
  await page.getByText('Signed in to the joined network', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).origin, remoteOrigin, 'website keeps its install scope');
  const auth = await page.evaluate(() => window.auth);
  assert.ok(N.authenticate(N.loadNetwork(), auth.token));
  assert.equal(await page.getByText('pairing code', { exact: true }).count(), 0);
  await page.reload();
  await page.getByText('Signed in to the joined network', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.auth.deviceId), auth.deviceId);
  const app = await context.newPage();
  await app.goto(remoteOrigin);
  await app.getByText('Signed in to the joined network', { exact: true }).waitFor();
  assert.equal(await app.evaluate(() => window.auth.deviceId), auth.deviceId);

  // A fresh desktop browser can block access to the local service.
  // The machine opens its own website with a one-time ticket after join.
  const localBase = 'http://127.0.0.1:' + hubPort;
  const blocked = await browser.newContext({ ignoreHTTPSErrors: true });
  await blocked.route(localBase + '/**', route => route.abort());
  const ticket = await fetch(localBase + '/api/auth/browser', {
    method: 'POST', headers: { authorization: 'Bearer ' + N.machineToken(N.loadNetwork()) },
  }).then(r => r.json());
  const tab = await blocked.newPage();
  await tab.goto(remoteOrigin + '/#pair=' + ticket.ticket);
  await tab.getByText('Signed in to the joined network', { exact: true }).waitFor({timeout: 5000});
  assert.equal(new URL(tab.url()).hash, '');
  assert.ok(N.authenticate(N.loadNetwork(), await tab.evaluate(() => window.auth.token)));
  await tab.reload();
  await tab.getByText('Signed in to the joined network', { exact: true }).waitFor({timeout: 5000});
  // Clearing the site's data removes the browser key, but not a passkey.
  const security = await blocked.newCDPSession(tab);
  await security.send('WebAuthn.enable');
  await security.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });
  const original = await tab.evaluate(() => window.auth);
  await tab.setViewportSize({ width: 390, height: 844 });
  await tab.evaluate(() => window.showDevices());
  await tab.getByRole('button', { name: /Save a passkey/ }).click({ timeout: 5000 });
  await tab.getByRole('button', { name: /Remove passkey/ }).waitFor({ timeout: 5000 });
  const restore = async () => {
    await security.send('Storage.clearDataForOrigin', { origin: remoteOrigin, storageTypes: 'all' });
    await tab.reload();
    const [check] = await Promise.all([
      tab.waitForResponse(r => r.url().endsWith('/api/passkey/verify'), { timeout: 5000 }),
      tab.getByRole('button', { name: 'Sign in with a passkey' }).click({ timeout: 5000 }),
    ]);
    return check;
  };
  const restored = await restore();
  assert.equal(restored.status(), 200);
  await tab.getByText('Signed in to the joined network', { exact: true }).waitFor({ timeout: 5000 });
  const recovered = await tab.evaluate(() => window.auth);
  assert.equal(recovered.deviceId, original.deviceId);
  assert.notEqual(N.authenticate(N.loadNetwork(), recovered.token).proofKey, N.authenticate(N.loadNetwork(), original.token).proofKey);
  assert.ok(await tab.evaluate(async () => (await window.localClient().passkey('status')).saved));
  const replay = await blocked.request.post(localBase + '/api/passkey/verify', {
    headers: { origin: remoteOrigin }, data: restored.request().postDataJSON(),
  });
  assert.equal(replay.status(), 403);
  N.revoke(N.loadNetwork(), original.deviceId);
  assert.equal((await restore()).status(), 403, 'a passkey cannot restore a removed device');
  await blocked.close();

  await page.evaluate(() => window.showAdd());
  await page.getByLabel('Computer kind').selectOption('vm');
  await page.getByRole('button', { name: 'Create join command' }).click();
  await page.locator('pre.snippet').waitFor();
  const command = await page.locator('pre.snippet').innerText();
  assert.ok(command.startsWith(`helm join '${remoteOrigin}/#join=`));
  assert.ok(requests.includes('/api/invite'), 'local desktop mints at the reachable public home');
  const code = new URL(command.slice(11, -1)).hash.slice(6);
  const { q } = await import('@helm/relay/db');
  assert.equal(q.inviteGet.get(code).role, 'vm');
  const phoneLink = await page.evaluate(() => window.localClient().newPassword());
  assert.equal(phoneLink.base, remoteOrigin, 'phone links also use the home that minted them');
  await page.evaluate(base => window.localClient().closePairing(base), phoneLink.base);
  assert.equal(q.authGet.get().expires_at, 0, 'closing a remote link closes the right pairing window');
});
