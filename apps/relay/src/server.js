import { guestAccess } from './guests.js';
import { loadNetwork } from '@helm/protocol/network';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serveVisualFrame } from './visual-frame.js';
import { closeAppWindow } from './app-window.js';

/**
 * Start a hub.
 *
 * Every machine in a network runs one of these. There is no designated
 * server: a phone can connect to whichever machine it can currently reach,
 * and that machine can authenticate it on its own, because membership is
 * proved by a signature against the shared network key rather than by a row
 * in some particular database. Losing any one machine costs you that machine,
 * not the network.
 */
export async function startRelay({
  port = 8787,
  password,
  dbFile,
  webRoot = null,
  host = '0.0.0.0',
  passwordTtlMs,
  openLogin = true,
} = {}) {
  // The data layer reads its location once, at import; set it before loading.
  if (dbFile) process.env.HELM_DB = dbFile;

  const http = await import('./http.js');
  const {
    makeHttpHandler, clientTokenFrom, identify, rotatePassword, ROLE, SECURITY_HEADERS, forwarded,
  } = http;
  const { createStaticHandler } = await import('./static.js');
  const { createWsLayer } = await import('./ws.js');

  // Starting up opens a fresh login window so there is always a way in from a
  // new device. It does not disturb devices that are already members - they
  // hold durable tokens and have no further use for a password.
  const auth = openLogin
    ? rotatePassword(password, passwordTtlMs)
    : { password: null, expiresAt: 0 };

  const { wss, online, reachable, attachMesh, meshChanged, meshEvent, meshSignal, connectedDevices, kick, callEnv, openTcp, stop: stopWs } = createWsLayer();
  const { db, saveSeen } = await import('./db.js');
  const guests = guestAccess({ db, network: loadNetwork, online: reachable, callEnv, port });
  const api = makeHttpHandler({ online: reachable, kick, connectedDevices, callEnv, guests });
  // Public links on <name>.<this host> - see share.js.
  const shares = (await import('./share.js')).createShareRoute({ online, callEnv, openTcp });

  const serveStatic = createStaticHandler({ webRoot, securityHeaders: SECURITY_HEADERS });

  // What the app checks against its own bundle: the hashed asset this hub's
  // index.html points at. An installed PWA resumes the page it loaded rather
  // than reloading, so without this an old bundle runs until it happens to
  // die. The answer is just a filename - nothing worth hiding behind auth.
  const version = async (req, res) => {
    try {
      const html = await readFile(join(webRoot, 'index.html'), 'utf8');
      const m = /src="([^"]*assets\/[^"]+)"/.exec(html);
      res.writeHead(200, {
        'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY_HEADERS,
      });
      res.end(JSON.stringify({ build: m?.[1] ?? null }));
    } catch {
      res.writeHead(404, { 'content-type': 'application/json', ...SECURITY_HEADERS });
      res.end('{}');
    }
  };

  // `/helm/...` is the app's own prefix, kept because clients send it: the
  // web app opens `/helm/ws` and older ones open `/ws`. It used to matter
  // more - everything outside it belonged to the machine's T3 - and now it
  // is simply stripped.
  const helmPath = (req) => {
    if (req.url === '/helm' || req.url.startsWith('/helm/')) {
      req.url = req.url.slice(5) || '/';
      return true;
    }
    return false;
  };

  const notFound = (res) => {
    res.writeHead(404, { 'content-type': 'application/json', ...SECURITY_HEADERS });
    res.end(JSON.stringify({ error: 'not found' }));
  };

  const routeHelm = (req, res) =>
    req.url === '/visual-frame'
      ? serveVisualFrame(req, res)
      : req.url === '/api/version'
      ? version(req, res)
      : req.url.startsWith('/api/')
      ? api(req, res)
      : serveStatic(req, res).then((served) => {
          if (served) return null;
          // Not an api path and not a file: helm's own 404. Falling through
          // to api() here would 401 an unknown page, which reads as auth, not
          // absence.
          notFound(res);
          return null;
        });

  const LOCAL_HOST = /^(127(?:\.\d{1,3}){3}|localhost|\[::1\])(:\d+)?$/;
  const loopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

  // The Close button of the Helm window on this desktop (app-window.js): only
  // a page this machine serves to itself may ask, so no other site can.
  const windowPage = (req) => loopback(req) && !forwarded(req)
    && LOCAL_HOST.test(String(req.headers.host || '')) && req.headers.origin === `http://${req.headers.host}`;
  const closeWindow = (res) => {
    const closed = closeAppWindow();
    res.writeHead(closed ? 204 : 404, SECURITY_HEADERS);
    res.end();
    return true;
  };

  const server = createServer((req, res) => {
    if ((!loopback(req) && !req.socket.encrypted) || req.headers['x-forwarded-proto'] === 'http') {
      res.writeHead(426, { 'content-type': 'text/plain' });
      res.end('Use HTTPS to connect to Helm.');
      return;
    }
    // A share's host is never helm: everything on it belongs to the shared
    // app. Caddy's certificate check is answered to Caddy alone.
    const handled = shares.owns(req) ? shares.route(req, res)
      : req.url.startsWith('/api/share/ask?') && loopback(req) && !forwarded(req) ? shares.ask(req, res).then(() => true)
      : req.url === '/api/window/close' && req.method === 'POST' && windowPage(req) ? closeWindow(res)
      : null;
    Promise.resolve(handled ?? (helmPath(req), routeHelm(req, res))).catch((err) => {
      // A handler that fails mid-answer - a share stream is the usual one -
      // cannot become a 500, only a dropped connection.
      if (res.headersSent) return res.destroy();
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    });
  });

  // Browsers cannot set an Authorization header on a WebSocket, so the web
  // app smuggles its token through the subprotocol list ("helm", <token>).
  // Reading it here keeps the credential out of Caddy and tunnel access logs,
  // which is where a ?token= query string would end up.
  const tokenFromProtocols = (header) =>
    String(header || '')
      .split(',')
      .map((p) => p.trim())
      .find((p) => p.startsWith('helm1.')) || null;

  wss.on('connection', (ws, req) => {
    const credential = tokenFromProtocols(req.headers['sec-websocket-protocol'])
      || clientTokenFrom(req.headers.authorization);
    // Recheck durable credentials without spending a one-use challenge twice.
    let initial;
    try {
      initial = JSON.parse(Buffer.from(credential.split('.')[1], 'base64url').toString());
    } catch { ws.close(1008); return; }
    const timer = setInterval(() => {
      const current = loadNetwork();
      // A browser stays connected until it is removed: its expiry is only
      // for older Helm (see authenticate).
      if (!current || current.revoked?.[initial.sub] || current.revoked?.[initial.issuer]) ws.close(1008, 'Sign in again.');
    }, 1000);
    timer.unref();
    ws.once('close', () => clearInterval(timer));
  });

  server.on('upgrade', (req, socket, head) => {
    // Node takes its own error listener off the socket before this event. A
    // caller who drops the connection at any step below must not stop Helm.
    socket.on('error', () => socket.destroy());
    if ((!loopback(req) && !req.socket.encrypted) || req.headers['x-forwarded-proto'] === 'http') {
      socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n');
      return;
    }
    if (shares.owns(req)) {
      shares.upgrade(req, socket, head).catch(() => socket.destroy());
      return;
    }
    // Upgrade listeners are synchronous EventEmitter callbacks: a malformed
    // request target must not throw out of this handler and kill the hub.
    let url;
    try { url = new URL(req.url, 'http://localhost'); }
    catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    // /helm/ws is helm's protocol by any name; /ws is the same endpoint for
    // older clients.
    if (url.pathname !== '/helm/ws' && url.pathname !== '/ws') return socket.destroy();

    // Header or subprotocol only. `?token=` used to be accepted here for older
    // clients, which undid the reason the subprotocol trick exists three lines
    // above: a query string is exactly what Caddy and every tunnel write to
    // their access logs, and a device token does not expire, so one log line
    // is a permanent credential. Nothing has sent one since the web app moved
    // to the subprotocol and the daemon to the header.
    const token =
      tokenFromProtocols(req.headers['sec-websocket-protocol']) ||
      clientTokenFrom(req.headers.authorization);
    const reject = () => {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
    };
    if (!token) return reject();

    const proof = String(req.headers['sec-websocket-protocol'] || '').split(',').map(p => p.trim()).find(p => p.startsWith('helmproof.'))?.slice(10);
    const who = identify(token, req, proof);
    if (!who) return reject();
    const { net, claims } = who;

    // Authentication requires a pinned machine signing key and roster entry.
    const machine = claims.role === ROLE.MACHINE ? net.machines[claims.sub] : null;

    // A machine attaches to exactly one hub as *itself*: its own, over
    // loopback, which is what lets a phone reach this machine through the hub
    // this machine is running. The daemon marks that link `role=self`.
    //
    // Any *other* self-attach is refused. It can only be a machine that dialled
    // an address which turned out to be its own (its public or LAN endpoint) -
    // a second env attachment for the same id, which supersedes the loopback
    // one, so the two knock each other down forever (invariant #2). The daemon
    // already excludes its own endpoints from what it dials; this is the
    // backstop for when it does not.
    const role = url.searchParams.get('role');
    if (machine && claims.sub === net.self
        && role !== 'client' && role !== 'proxy' && role !== 'self') {
      socket.write('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }

    // A program or browser on this machine, talking to it directly. Caddy
    // also comes over loopback, but with the public host and X-Forwarded-For.
    const local = loopback(req) && LOCAL_HOST.test(String(req.headers.host || '')) && !forwarded(req);
    const asClient = () =>
      wss.handleUpgrade(req, socket, head, (ws) =>
        // `sub` is who this socket authenticated as, kept so a revocation can
        // cut the live connection instead of only refusing the next one.
        // `machine` remembers which kind of credential that was - a client
        // socket holding a machine credential may submit to the handoff
        // queue, which a device token never may.
        wss.emit('connection', ws, req, {
          role: 'client', sub: claims.sub, machine: claims.role === ROLE.MACHINE,
          local,
        })
      );

    // A machine attaches as an environment - unless it is asking to drive
    // one. `helm proxy` and the desktop app both use the machine's own
    // credential as a client; registering them as the environment would evict
    // the daemon actually serving it.
    if (machine && url.searchParams.get('role') !== 'client'
                && url.searchParams.get('role') !== 'proxy') {
      let info = {};
      try { info = JSON.parse(url.searchParams.get('info') || '{}'); } catch {}
      return wss.handleUpgrade(req, socket, head, (ws) =>
        wss.emit('connection', ws, req, {
          role: 'env', env: { id: machine.id, name: machine.name }, info, local,
        })
      );
    }
    return asClient();
  });

  // Surface listen failures as a rejection rather than letting the server's
  // unhandled 'error' event take the whole process down with a stack trace.
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return {
    server, port, guests, online, attachMesh, meshChanged, meshEvent, meshSignal,
    password: auth.password,
    expiresAt: auth.expiresAt,
    stop: () => { guests.stop(); stopWs(); server.close(); saveSeen(); },
  };
}
