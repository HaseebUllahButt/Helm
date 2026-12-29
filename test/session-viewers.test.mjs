import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionViewers } from '../packages/connect/src/session-viewers.js';

function fixture(t, terminal) {
  const s = { id: 'chat', pty: !!terminal };
  const sessions = { get: () => s, events: { last: () => 0 }, watch: (...args) => viewers.watch(...args),
    watching: id => viewers.watching(id) };
  const viewers = new SessionViewers(sessions, { index: new Map([[s.id, s]]), terminal: () => terminal });
  t.after(() => viewers.stop());
  return { viewers, sessions };
}

test('PTY attachment preserves the host snapshot position and supports older hosts', async t => {
  const terminal = { snapshot: async () => ({ text: '🙂é中', position: 40 }), renew: async () => ({ ok: true }) };
  const { viewers } = fixture(t, terminal);
  const screen = await viewers.attach('chat');
  assert.equal(screen.position, 40);
  assert.equal(screen.text, '🙂é中');
  assert.equal((await viewers.attach('chat', { renew: true })).text, null);
  terminal.snapshot = async () => ({ text: 'old host' });
  assert.equal((await viewers.attach('chat')).position, undefined);
  assert.equal(viewers.watching('chat'), true);
  viewers.forget('chat');
  assert.equal(viewers.watching('chat'), false);
});


test('a live picture goes by number only when every open view can load it', t => {
  const { viewers } = fixture(t);
  assert.equal(viewers.loadPhotos('chat'), false);
  viewers.watch('chat', 'phone', { photos: true });
  assert.equal(viewers.loadPhotos('chat'), true);
  viewers.watch('chat', 'older app');
  assert.equal(viewers.loadPhotos('chat'), false);
  viewers.unwatch('chat', 'older app');
  assert.equal(viewers.loadPhotos('chat'), true);
  viewers.unwatch('chat', 'phone');
  assert.equal(viewers.loadPhotos('chat'), false);
});

test('native history grows its byte window even when a large tool result hides all older messages', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-native-window-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'chat.jsonl');
  const records = Array.from({ length: 150 }, (_, i) => JSON.stringify({ type: 'assistant',
    message: { id: 'm' + i, content: [{ type: 'text', text: 'Reply ' + i }] } }));
  records.push(JSON.stringify({ type: 'progress', data: 'x'.repeat((4 << 20) + 1000) }));
  writeFileSync(path, records.join('\n') + '\n');
  const { viewers, sessions } = fixture(t);
  Object.assign(sessions.get(), { engine: 'claude', transcript: path });
  sessions.events.tail = () => [];
  const first = await viewers.messages('chat', { limit: 40 });
  assert.equal(first.hasMore, true, 'a byte boundary does not mean the chat starts here');
  const older = await viewers.messages('chat', { limit: 80, pageBytes: 8 << 20 });
  assert.equal(older.messages.length, 80);
  assert.equal(older.hasMore, true);
  const all = await viewers.messages('chat', { limit: 200, pageBytes: 20 << 20 });
  assert.equal(all.messages.length, 150);
  assert.equal(all.hasMore, false);
  assert.equal(all.messages[0].text, 'Reply 0');
});

test('a terminal chat names its pictures, and gives one by its number', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-native-photo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'chat.jsonl');
  const data = Buffer.from('a picture').toString('base64');
  writeFileSync(path, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user',
    content: [{ type: 'input_text', text: 'look' }, { type: 'input_image', image_url: `data:image/png;base64,${data}` }] } }) + '\n');
  const open = () => {
    const { viewers, sessions } = fixture(t);
    Object.assign(sessions.get(), { engine: 'codex', transcript: path });
    sessions.events.tail = () => [];
    return viewers;
  };
  const viewers = open();
  assert.equal((await viewers.messages('chat')).messages[0].attachments[0].data, data, 'an older app gets the bytes');
  const [file] = (await viewers.messages('chat', { photos: false })).messages[0].attachments;
  assert.equal(file.data, undefined);
  assert.equal(await viewers.photo('chat', file.ref), data);
  assert.equal(await open().photo('chat', file.ref), data, 'after a restart too');
  assert.equal(await viewers.photo('chat', '0'.repeat(32)), null);
});
