import http from 'node:http';
import zlib from 'node:zlib';
import { Duplex, pipeline } from 'node:stream';
import { HOP_HEADERS, NO_ANSWER } from '@helm/protocol/share';
import { connectLoopback } from './loopback.js';

/**
 * The sharing machine's end of a link's HTTP tunnel.
 *
 * A raw tunnel carries one app connection. An app that closes after each
 * answer (python's http.server, many small servers) then cost every file
 * two more round trips through the hub, and text left the machine at full
 * size. Here the tunnel ends in an HTTP server inside Helm instead: the
 * tunnel stays open for the next file whatever the app does, and text is
 * compressed before it leaves the machine. The app sees the same request.
 *
 * Nothing is stored, and nothing is held back: a reply of unknown length is
 * flushed after each piece. Websockets never come here (share.js upgrade).
 */

const { constants: Z } = zlib;
// Text that only ends when the app says so is a live stream, not a file.
const LIVE = /event-stream|ndjson|jsonl|json-seq|stream\+json|grpc|multipart/;
const TEXT = /^(?:text\/|application\/(?:json|javascript|x-javascript|ecmascript|xml|wasm|manifest\+json|x-httpd-php)\b|(?:application|image|model)\/[\w.-]+\+(?:json|xml)\b|font\/(?:ttf|otf)\b)/;
// Below this a compressed reply still fills one packet.
const SMALL = 1024;

/** 'br', 'gzip' or null: how to send this reply, from the app's own headers. */
export function replyEncoding(method, asked, status, reply) {
  if (method === 'HEAD' || asked.range || status < 200 || [204, 205, 206, 304].includes(status)) return null;
  if (reply['content-encoding'] || reply['content-range']) return null;
  if (/\bno-transform\b/i.test(reply['cache-control'] || '')) return null;
  const type = String(reply['content-type'] || '').toLowerCase();
  if (LIVE.test(type) || !TEXT.test(type)) return null;
  if (reply['content-length'] != null && !(Number(reply['content-length']) >= SMALL)) return null;
  const takes = new Set(String(asked['accept-encoding'] || '').toLowerCase().split(',')
    .map((part) => part.trim().split(/\s*;\s*/))
    .filter(([, q]) => !/^q=0(?:\.0*)?$/.test(q || '')).map(([name]) => name));
  return takes.has('br') ? 'br' : takes.has('gzip') ? 'gzip' : null;
}

function compressor(encoding, length) {
  const known = Number(length) > 0;
  if (encoding === 'gzip') return zlib.createGzip(known ? {} : { flush: Z.Z_SYNC_FLUSH });
  return zlib.createBrotliCompress({
    ...(known ? {} : { flush: Z.BROTLI_OPERATION_FLUSH }),
    params: { [Z.BROTLI_PARAM_QUALITY]: 5, ...(known ? { [Z.BROTLI_PARAM_SIZE_HINT]: Number(length) } : {}) },
  });
}

/** The app's headers for the hub, in order, with `encoding` applied. */
function replyHeaders(raw, encoding) {
  const out = [];
  let vary = null;
  for (let i = 0; i < raw.length; i += 2) {
    const key = raw[i].toLowerCase();
    if (HOP_HEADERS.has(key) || key === NO_ANSWER) continue;
    if (encoding) {
      // These describe the bytes the app sent, not the ones that leave here.
      if (['content-length', 'accept-ranges', 'content-md5', 'digest', 'content-digest'].includes(key)) continue;
      if (key === 'vary') { vary = vary ? `${vary}, ${raw[i + 1]}` : raw[i + 1]; continue; }
      if (key === 'etag' && !raw[i + 1].startsWith('W/')) { out.push(raw[i], `W/${raw[i + 1]}`); continue; }
    }
    out.push(raw[i], raw[i + 1]);
  }
  if (encoding) {
    out.push('Content-Encoding', encoding);
    out.push('Vary', !vary ? 'Accept-Encoding' : /\*|accept-encoding/i.test(vary) ? vary : `${vary}, Accept-Encoding`);
  }
  return out;
}

// A new app connection for each request: loopback costs nothing, and a kept
// one can close just as the next request takes it.
const apps = new http.Agent({ keepAlive: true });
apps.createConnection = ({ port }) => connectLoopback(Number(port));
apps.keepSocketAlive = () => false;

function carry(req, res) {
  const headers = {};
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const key = req.rawHeaders[i];
    if (!HOP_HEADERS.has(key.toLowerCase())) headers[key] = headers[key] == null ? req.rawHeaders[i + 1] : `${headers[key]}, ${req.rawHeaders[i + 1]}`;
  }
  if (req.headers['transfer-encoding']) headers['Transfer-Encoding'] = 'chunked';
  const up = http.request({ port: req.socket.appPort, method: req.method, path: req.url, headers, agent: apps, maxHeaderSize: 256 * 1024 });
  up.on('response', (reply) => {
    const encoding = replyEncoding(req.method, req.headers, reply.statusCode, reply.headers);
    res.writeHead(reply.statusCode, reply.statusMessage, replyHeaders(reply.rawHeaders, encoding));
    // A broken reply must break the tunnel too, never end as a short file.
    const done = (err) => { if (err) res.destroy(); };
    if (encoding) pipeline(reply, compressor(encoding, reply.headers['content-length']), res, done);
    else pipeline(reply, res, done);
    res.flushHeaders();
  });
  up.on('error', () => {
    if (res.headersSent) { if (!res.writableEnded) res.destroy(); return; }
    res.writeHead(502, { [NO_ANSWER]: '1', connection: 'close', 'content-length': 0 });
    res.end();
  });
  // The visitor left: the app can stop its work.
  res.on('close', () => { if (!res.writableFinished) up.destroy(); });
  req.pipe(up);
}

// The hub owns the deadlines (share.js): a live stream or a long upload has none.
const gateway = http.createServer({ requestTimeout: 0, headersTimeout: 0, keepAliveTimeout: 0, maxHeaderSize: 256 * 1024 }, carry);
gateway.timeout = 0;

/** One of two joined streams: what one end writes, the other end reads. */
class End extends Duplex {
  other = null;
  waiting = null; // the other end's write, until this end reads again
  constructor() { super({ allowHalfOpen: false }); }
  _read() { const next = this.waiting; this.waiting = null; next?.(); }
  _write(chunk, _encoding, done) {
    if (this.other.destroyed) done(new Error('tunnel closed'));
    else if (this.other.push(chunk)) done();
    else this.other.waiting = done;
  }
  _final(done) { if (!this.other.destroyed) this.other.push(null); done(); }
  _destroy(err, done) {
    const held = this.waiting; this.waiting = null;
    held?.(new Error('tunnel closed'));
    // After a clean end the other side still reads the last bytes.
    if (!this.writableFinished) this.other.destroy();
    done(err);
  }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  setTimeout() { return this; }
}

/** A stream that speaks HTTP for the app on `port`: a tunnel's far socket. */
export function connectApp(port) {
  const near = new End(), far = new End();
  near.other = far; far.other = near;
  far.appPort = port;
  gateway.emit('connection', far);
  return near;
}
