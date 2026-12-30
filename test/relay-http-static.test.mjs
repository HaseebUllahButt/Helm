import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtemp, mkdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gunzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { createStaticHandler } from '../apps/relay/src/static.js';

const temp = await mkdtemp(join(tmpdir(), 'helm-relay-http-'));
process.env.HELM_DB = join(temp, 'relay.sqlite');
const { readBody } = await import('../apps/relay/src/http.js');

const collectResponse = (url, options = {}) => new Promise((resolve, reject) => {
  const req = httpRequest(url, options, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve({
      status: res.statusCode,
      headers: res.headers,
      body: Buffer.concat(chunks),
    }));
  });
  req.on('error', reject);
  req.end();
});

async function withStaticServer(root, run) {
  const serve = createStaticHandler({
    webRoot: root,
    securityHeaders: { 'x-content-type-options': 'nosniff' },
  });
  const server = createServer(async (req, res) => {
    if (await serve(req, res)) return;
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test.after(async () => { await rm(temp, { recursive: true, force: true }); });

test('static ETags validate and the cache invalidates after edits', async () => {
  const root = join(temp, 'validators');
  await mkdir(root, { recursive: true });
  const file = join(root, 'index.html');
  const firstBody = Buffer.from(`<html>${'first '.repeat(200)}</html>`);
  await writeFile(file, firstBody);

  await withStaticServer(root, async (base) => {
    const first = await collectResponse(`${base}/`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(first.status, 200);
    assert.equal(first.headers['cache-control'], 'no-cache');
    assert.equal(first.headers['content-encoding'], 'gzip');

    const unchanged = await collectResponse(`${base}/`, {
      headers: { 'accept-encoding': 'gzip', 'if-none-match': `W/${first.headers.etag}` },
    });
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.body.length, 0);
    assert.equal(unchanged.headers['content-encoding'], 'gzip');

    const nextBody = Buffer.from(`<html>${'second'.repeat(200)}</html>`);
    await writeFile(file, nextBody);
    const changedTime = new Date(Date.now() + 2_000);
    await utimes(file, changedTime, changedTime);
    const changed = await collectResponse(`${base}/`, { headers: { 'accept-encoding': 'gzip' } });
    assert.notEqual(changed.headers.etag, first.headers.etag);
    assert.deepEqual(gunzipSync(changed.body), nextBody);
  });
});

test('a replacement script never serves the previous build’s compressed bytes', async () => {
  const root = join(temp, 'compressed');
  await mkdir(join(root, 'assets'), { recursive: true });
  const file = join(root, 'assets/app.js');
  const script = Buffer.from('const a = 1;\n'.repeat(100));
  const packed = brotliCompressSync(script);
  await writeFile(file, script);
  await writeFile(file + '.br', packed);
  await withStaticServer(root, async base => {
    const get = () => collectResponse(base + '/assets/app.js', { headers: { 'accept-encoding': 'br' } });
    assert.deepEqual((await get()).body, packed);
    const replacement = Buffer.from('const a = 2;\n'.repeat(101));
    await writeFile(file, replacement);
    assert.deepEqual(brotliDecompressSync((await get()).body), replacement);
  });
});

test('an app that holds an older file gets only the differences', async () => {
  const root = await mkdtemp(join(temp, 'patch-'));
  await mkdir(join(root, 'assets'));
  const before = Array.from({ length: 4000 }, (_, i) => `const value${i} = ${i * 7919 % 10007};`).join('');
  const after = before.replace('const value2000 =', 'const added = "é";const value2000 =').slice(40);
  await writeFile(join(root, 'assets/index-aaaaaaaa.js'), before);
  await writeFile(join(root, 'assets/index-bbbbbbbb.js'), after);
  await writeFile(join(root, 'secret.js'), before);
  await withStaticServer(root, async (url) => {
    const file = `${url}/assets/index-bbbbbbbb.js`;
    const res = await collectResponse(`${file}?from=index-aaaaaaaa.js`, { headers: { 'accept-encoding': 'br' } });
    assert.equal(res.headers['x-helm-patch'], '1');
    assert.ok(res.body.length < 300, `${res.body.length} bytes`);
    const { ops } = JSON.parse(brotliDecompressSync(res.body));
    let made = '', at = 0;
    for (const op of ops) { if (typeof op === 'string') made += op; else { at += op[0]; made += before.slice(at, at + op[1]); at += op[1]; } }
    assert.equal(made, after);
    for (const from of ['index-cccccccc.js', '..%2Fsecret.js', 'index-bbbbbbbb.js']) {
      const whole = await collectResponse(`${file}?from=${from}`);
      assert.equal(whole.headers['x-helm-patch'], undefined);
      assert.equal(whole.body.toString(), after);
    }
  });
});

test('static paths reject malformed encodings and symlinks outside the web root', async () => {
  const root = join(temp, 'contained');
  const outside = join(temp, 'outside.txt');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'index.html'), '<html>safe</html>');
  await writeFile(outside, 'secret outside web root');
  await symlink(outside, join(root, 'leak.txt'));

  await withStaticServer(root, async (base) => {
    const link = await collectResponse(`${base}/leak.txt`);
    assert.equal(link.status, 404);
    assert.doesNotMatch(link.body.toString(), /secret outside/);

    const traversal = await collectResponse(`${base}/%2e%2e%2foutside.txt`);
    assert.notEqual(traversal.body.toString(), 'secret outside web root');

    const malformed = await collectResponse(`${base}/%ZZ`);
    assert.equal(malformed.status, 404);

    const normalizedIndex = await collectResponse(`${base}/assets/%2e%2e%2findex.html`);
    assert.equal(normalizedIndex.status, 200);
    assert.equal(normalizedIndex.headers['cache-control'], 'no-cache');
  });
});

test('readBody counts UTF-8 bytes across chunks and drains oversized requests without retaining data', async () => {
  const splitUtf8 = Readable.from([
    Buffer.from('{"label":"'),
    Buffer.from([0xc3]),
    Buffer.from([0xa9]),
    Buffer.from('"}'),
  ]);
  assert.deepEqual(await readBody(splitUtf8), { label: 'é' });

  const incoming = Readable.from([
    Buffer.from('{"label":"'),
    Buffer.from('é'.repeat(500_000)),
    Buffer.from('"}'),
  ]);
  const ended = once(incoming, 'end');
  await assert.rejects(readBody(incoming), /body too large/);
  await ended;
  assert.equal(incoming.listenerCount('data'), 0);
  assert.equal(incoming.readableEnded, true);
});

test('readBody rejects an aborted request and consumes a late stream error', async () => {
  const incoming = new EventEmitter();
  incoming.complete = false;
  incoming.resume = () => {};
  const reading = readBody(incoming);
  incoming.emit('data', Buffer.from('{"partial":'));
  incoming.emit('aborted');
  await assert.rejects(reading, /request aborted/);
  assert.doesNotThrow(() => incoming.emit('error', new Error('late stream error')));
  incoming.emit('close');
  assert.equal(incoming.listenerCount('error'), 0);
});
