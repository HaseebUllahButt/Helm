import type { Client } from '../client';
import { txn } from '../idb';
import type { HelmEvent } from './types';

/**
 * Pictures in messages, by the number their machine gives them. A chat page
 * and a live message name each picture, and this device loads it once, when
 * it shows it. Inside the page, two old screenshots made a chat of 20 KB one
 * of 74 KB, and a phone downloaded each photo it had just sent.
 *
 * The number comes from the content, so a sent photo is known before the
 * machine answers.
 */
const PREFIX = 'chat-photo:';
/** Pictures kept on the device; the ones shown longest ago go first. */
const KEEP = 200;
const HOT_CHARS = 12_000_000;
const hot = new Map<string, string>();
let hotChars = 0;
const loading = new Map<string, Promise<string | null>>();

function remember(ref: string, data: string) {
  hotChars -= hot.get(ref)?.length ?? 0;
  hot.delete(ref); hot.set(ref, data); hotChars += data.length;
  for (const [old, bytes] of hot) {
    if (hotChars <= HOT_CHARS || old === ref) break;
    hot.delete(old); hotChars -= bytes.length;
  }
}

let saves = 0;
async function keep(ref: string, data: string) {
  await txn('kv', 'readwrite', (s) => s.put({ data, at: Date.now() }, PREFIX + ref)).catch(() => {});
  if (saves++ % 20) return;
  const all = IDBKeyRange.bound(PREFIX, `${PREFIX}\uffff`);
  const keys = await txn<IDBValidKey[]>('kv', 'readonly', (s) => s.getAllKeys(all)).catch(() => []);
  if (!keys || keys.length <= KEEP) return;
  const ages = await Promise.all(keys.map(async (key) => ({ key, at: (await txn<{ at: number }>('kv', 'readonly', (s) => s.get(key)).catch(() => null))?.at ?? 0 })));
  for (const { key } of ages.sort((a, b) => a.at - b.at).slice(0, keys.length - KEEP)) await txn('kv', 'readwrite', (s) => s.delete(key)).catch(() => {});
}

/** The picture if this device can show it at once. */
export const photoNow = (ref: string) => hot.get(ref);

/** The picture's base64, or null when the machine no longer has it. */
export function loadPhoto(client: Client, env: string, chat: string, ref: string): Promise<string | null> {
  const now = hot.get(ref);
  if (now) return Promise.resolve(now);
  const running = loading.get(ref);
  if (running) return running;
  const load = (async () => {
    const saved = await txn<{ data: string }>('kv', 'readonly', (s) => s.get(PREFIX + ref)).catch(() => null);
    if (saved?.data) { remember(ref, saved.data); return saved.data; }
    const { data } = await client.rpc<{ data: string | null }>(env, 'session.photo', { id: chat, ref }, 30_000);
    if (data) { remember(ref, data); void keep(ref, data); }
    return data;
  })().finally(() => loading.delete(ref));
  loading.set(ref, load);
  return load;
}

type Named = { mime: string; data?: string; ref?: string; missing?: boolean };
/** The same files with the bytes of their pictures, for a send, an edit or a draft. */
export const withPhotos = <T extends Named>(client: Client, env: string, chat: string, files: T[]): Promise<T[]> =>
  Promise.all(files.map(async (file) => {
    if (file.data || !file.ref || file.missing) return file;
    const data = await loadPhoto(client, env, chat, file.ref);
    return data ? { ...file, data } : { ...file, missing: true };
  }));

/** Keep pictures that this device sends, so they never come back over the link. */
export async function keepSent(files: { mime?: string; data?: string }[] | undefined) {
  if (!globalThis.crypto?.subtle) return; // A plain http page cannot work out the number.
  for (const file of files ?? []) {
    if (!file.data || !file.mime?.startsWith('image/')) continue;
    try {
      const bytes = Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0));
      const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const ref = Array.from(sum.slice(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
      remember(ref, file.data); void keep(ref, file.data);
    } catch { /* The machine sends it back instead. */ }
  }
}

/** Bring the pictures of a page read ahead, one at a time, for a view without a link. */
export async function readPhotosAhead(client: Client, env: string, chat: string, events: HelmEvent[]) {
  for (const event of events) for (const file of (event.attachments ?? []) as Named[]) {
    if (!file.ref || file.data || file.missing || !file.mime?.startsWith('image/')) continue;
    if (!client.quickLink?.(env)) return;
    await loadPhoto(client, env, chat, file.ref).catch(() => {});
  }
}

export async function forgetPhotos() {
  hot.clear(); hotChars = 0;
  await txn('kv', 'readwrite', (s) => s.delete(IDBKeyRange.bound(PREFIX, `${PREFIX}\uffff`))).catch(() => {});
}
