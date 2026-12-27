import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { basename, resolve, join, dirname, sep } from 'node:path';
import { homedir } from 'node:os';
import { COPIES_DIR, SCRATCH_DIR } from './paths.js';
import { REVIEW_FILE } from './restore-guard.js';
import { KEY_NAME, SEALED_NAME } from './sudo.js';

const MAGIC = Buffer.from('HELMBK01');
const fail = message => { throw new Error(message); };
// The admin password and its key stay on their machine (sudo.js).
const NEVER_BACKED_UP = new Set([KEY_NAME, SEALED_NAME]);
// Helm makes this link again when it starts (own-node.js).
const OWN_LINK = /^helm-node(\.\d+\.tmp)?$/;
/** Whether a saved path stays below the restore folder. Only Windows reads a backslash as a folder mark. */
const safePath = path => typeof path === 'string' && !!path && !path.includes('\0') && !(process.platform === 'win32' && path.includes('\\'))
  && !path.split('/').some(p => !p || p === '.' || p === '..' || p === REVIEW_FILE);
// Project copies and scratch files hold links, and nothing a restore needs.
const NOT_DATA = new Set([basename(COPIES_DIR), basename(SCRATCH_DIR)]);
const inside = (parent, child) => child === parent || child.startsWith(parent + sep);
const key = (password, salt) => {
  if (!Buffer.isBuffer(password) || password.length < 12) fail('Use a secret with at least 12 bytes. Pass it in memory, not in command arguments.');
  return scryptSync(password, salt, 32);
};
/**
 * The archive is one JSON text, `{"format":1,"entries":[{path, kind, data}]}`,
 * encrypted. It is written and read in pieces: a data folder can be larger
 * than the longest string Node can hold. Keep the text exactly as
 * JSON.stringify writes it; every Helm version reads the same format.
 */
const HEAD = '{"format":1,"entries":[', PIECE = 3 * 1024 * 1024;

function* filePieces(file) {
  const fd = openSync(file, 'r');
  try {
    // Base64 joins cleanly only after whole groups of 3 bytes.
    const bytes = Buffer.allocUnsafe(PIECE);
    for (let filled = PIECE; filled === PIECE;) {
      filled = 0;
      for (let n; filled < PIECE && (n = readSync(fd, bytes, filled, PIECE - filled, null)) > 0;) filled += n;
      yield bytes.toString('base64', 0, filled);
    }
  } finally { closeSync(fd); }
}

function* entries(root, count, prefix = '') {
  for (const name of readdirSync(join(root, prefix)).sort()) {
    if (NEVER_BACKED_UP.has(name)) continue;
    const path = prefix ? `${prefix}/${name}` : name;
    if (!prefix && NOT_DATA.has(name)) continue;
    const full = join(root, path), stat = lstatSync(full);
    if (!prefix && stat.isSymbolicLink() && OWN_LINK.test(name)) continue;
    if (!stat.isDirectory() && !stat.isFile()) fail(`Use an offline folder with only regular files and folders. Remove this ${stat.isSymbolicLink() ? 'link' : 'special file'} from the copy: ${path}`);
    if (name === REVIEW_FILE) fail('Do not back up restored data before review.');
    if (!safePath(path)) fail(`Helm cannot restore a file with this name. Rename it in the copy: ${path}`);
    yield `${count.entries++ ? ',' : ''}{"path":${JSON.stringify(path)},"kind":`;
    if (stat.isDirectory()) { yield '"folder"}'; yield* entries(root, count, path); }
    else { count.files++; yield '"file","data":"'; yield* filePieces(full); yield '"}'; }
  }
}

/** Pass the whole archive text to `each`; returns its size, file count and hash. */
function eachPiece(source, each = () => {}) {
  const count = { entries: 0, files: 0 }, hash = createHash('sha256');
  let bytes = 0;
  const pass = (text) => { const piece = Buffer.from(text); bytes += piece.length; hash.update(piece); each(piece); };
  pass(HEAD);
  for (const text of entries(source, count)) if (text) pass(text);
  pass(']}');
  return { files: count.files, bytes, hash: hash.digest('hex') };
}

/** Reads the decrypted archive text from the start, a piece at a time. */
class ArchiveText {
  #buffer = Buffer.alloc(0);
  #at = 52;
  constructor(fd, derived, head) {
    this.fd = fd;
    this.decipher = createDecipheriv('aes-256-gcm', derived, head.subarray(24, 36));
    this.decipher.setAAD(MAGIC); this.decipher.setAuthTag(head.subarray(36, 52));
  }
  /** Decrypt one more piece, or null at the end; the end proves that nothing was changed. */
  piece() {
    if (!this.decipher) return null;
    const bytes = Buffer.allocUnsafe(PIECE), n = readSync(this.fd, bytes, 0, PIECE, this.#at);
    this.#at += n;
    if (n) return this.decipher.update(bytes.subarray(0, n));
    const last = this.decipher.final();
    this.decipher = null;
    return last;
  }
  #more() {
    const piece = this.piece();
    if (piece) this.#buffer = Buffer.concat([this.#buffer, piece]);
    return !!piece;
  }
  /** Whether `text` comes next; it is passed over then. */
  skip(text) {
    while (this.#buffer.length < text.length && this.#more());
    if (this.#buffer.toString('latin1', 0, text.length) !== text) return false;
    this.#buffer = this.#buffer.subarray(text.length);
    return true;
  }
  /** The short text before `end`, which is passed over, or null. */
  until(end) {
    let at;
    while ((at = this.#buffer.indexOf(end)) < 0 && this.#buffer.length < 1024 * 1024 && this.#more());
    if (at < 0) return null;
    const text = this.#buffer.toString('utf8', 0, at);
    this.#buffer = this.#buffer.subarray(at + end.length);
    return text;
  }
  /** Decode Base64 up to its closing quote. False when it is not valid. */
  base64(each) {
    for (;;) {
      const quote = this.#buffer.indexOf('"');
      const ready = quote >= 0 ? quote : Math.max(0, this.#buffer.length - 4) & ~3;
      const text = this.#buffer.toString('latin1', 0, ready);
      if (text.length % 4 || !(quote >= 0 ? BASE64 : /^[A-Za-z0-9+/]*$/).test(text)) return false;
      if (ready) each(Buffer.from(text, 'base64'));
      this.#buffer = this.#buffer.subarray(quote >= 0 ? quote + 1 : ready);
      if (quote >= 0) return true;
      if (!this.#more()) return false;
    }
  }
  get ended() { while (!this.#buffer.length && this.#more()); return !this.#buffer.length; }
}
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Write every entry below `root`. The whole archive must be proved unchanged first. */
function unpack(text, root) {
  const unsafe = () => fail('The backup contains an unsafe file record.');
  if (!text.skip(HEAD)) fail('The backup description is not supported.');
  const seen = new Set();
  for (let first = true; !text.skip(']}'); first = false) {
    if (!first && !text.skip(',') || !text.skip('{"path":')) unsafe();
    const kind = '","kind":"', quoted = text.until(kind);
    let path;
    try { path = JSON.parse(`${quoted}"`); } catch { unsafe(); }
    if (!safePath(path) || seen.has(path)) unsafe();
    seen.add(path);
    const file = join(root, path);
    if (text.skip('folder"}')) { mkdirSync(file, { recursive: true, mode: 0o700 }); continue; }
    if (!text.skip('file","data":"')) unsafe();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const fd = openSync(file, 'wx', 0o600);
    try {
      if (!text.base64(bytes => writeFileSync(fd, bytes)) || !text.skip('}')) unsafe();
    } finally { closeSync(fd); }
  }
  if (!text.ended) unsafe();
}

/** Caller must stop all writers first. Never stop the owner's services here. */
export function createBackup({ source, destination, password, offline = false, write = writeFileSync }) {
  if (!offline) fail('Stop all writers and confirm that this backup source is offline.');
  source = realpathSync(source); destination = resolve(destination);
  if (inside(source, realpathSync(dirname(destination)))) fail('Save the backup outside the source folder.');
  if (!lstatSync(source).isDirectory()) fail('Choose an offline source folder.');
  const salt = randomBytes(16), iv = randomBytes(12), derived = key(password, salt);
  try {
    const before = eachPiece(source);
    const cipher = createCipheriv('aes-256-gcm', derived, iv);
    cipher.setAAD(MAGIC);
    const temp = `${destination}.partial-${randomBytes(12).toString('hex')}`;
    try {
      const fd = openSync(temp, 'wx', 0o600);
      try {
        write(fd, Buffer.concat([MAGIC, salt, iv, Buffer.alloc(16)]));
        const saved = eachPiece(source, piece => write(fd, cipher.update(piece)));
        if (saved.hash !== before.hash) fail('The source changed during backup. Stop all writers first.');
        write(fd, cipher.final());
        const tag = cipher.getAuthTag();
        if (writeSync(fd, tag, 0, tag.length, 36) !== tag.length) fail('Helm could not finish the backup file.');
        fsyncSync(fd);
      } finally { closeSync(fd); }
      // A hard link publishes a complete file without replacing any existing file.
      linkSync(temp, destination);
    } finally { rmSync(temp, { force: true }); }
    return { files: before.files, bytes: before.bytes };
  } finally { derived.fill(0); }
}

function canonicalNew(path) {
  path = resolve(path);
  return join(realpathSync(dirname(path)), path.split(sep).at(-1));
}

/** No activation option. All records, including removals and receipts, stay inert. */
export function restoreBackup({ archive, destination, password }) {
  destination = canonicalNew(destination);
  const production = existsSync(join(homedir(), '.helm')) ? realpathSync(join(homedir(), '.helm')) : join(realpathSync(homedir()), '.helm');
  if (inside(production, destination)) fail('Restore only to a new offline folder outside production Helm.');
  if (existsSync(destination)) fail('Restore only to a new empty destination. Choose a folder that does not exist.');
  const fd = openSync(archive, 'r');
  let derived;
  try {
    const head = Buffer.alloc(52);
    if (readSync(fd, head, 0, 52, 0) !== 52 || fstatSync(fd).size < 53 || !head.subarray(0, 8).equals(MAGIC)) fail('This is not a supported Helm backup.');
    derived = key(password, head.subarray(8, 24));
    // Read it all once before any file is made: only the end of the archive
    // proves that the secret is right and that nothing in it was changed.
    try { for (const text = new ArchiveText(fd, derived, head); text.piece();); }
    catch { fail('Cannot open this backup. Check the secret and the backup file.'); }
    return publish(destination, root => unpack(new ArchiveText(fd, derived, head), root));
  } finally { derived?.fill(0); closeSync(fd); }
}

/** Fill a private folder, then give it its name in one step. */
function publish(destination, fill) {
  const stage = `${destination}.partial-${randomBytes(12).toString('hex')}`;
  mkdirSync(stage, { mode: 0o700 });
  try {
    const root = join(stage, 'data'); mkdirSync(root, { mode: 0o700 });
    const marker = JSON.stringify({ format: 1, blocked: true, reason: 'Review current trusted removals and completed actions. Do not replay saved work.' });
    writeFileSync(join(stage, REVIEW_FILE), marker, { mode: 0o600 });
    writeFileSync(join(root, REVIEW_FILE), marker, { mode: 0o600 });
    fill(root);
    // mkdir claims the destination without overwriting a concurrent restore.
    mkdirSync(destination, { mode: 0o700 });
    try {
      renameSync(join(stage, REVIEW_FILE), join(destination, REVIEW_FILE));
      renameSync(root, join(destination, 'data'));
    } catch (error) { rmSync(destination, { recursive: true, force: true }); throw error; }
    return { directory: destination, data: join(destination, 'data'), blocked: true };
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
