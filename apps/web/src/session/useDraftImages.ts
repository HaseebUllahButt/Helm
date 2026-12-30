import { useCallback, useEffect, useMemo, useState, type SetStateAction } from 'react';
import { freeStorage, txn } from '../idb';
import { loadDraft } from '../draftStore';

type Image = { name: string; mime: string; data: string; url: string };
type StoredImage = Omit<Image, 'url'>;

/**
 * The unsent files of one chat. They are in memory from the moment they are
 * added, so the box shows and sends them without waiting for the browser's
 * storage. The box saves them behind that, again and again until it works.
 * It lives outside the screen: files that are not saved yet are still there
 * when the owner comes back to the chat.
 */
interface Box {
  key: string;
  images: Image[];
  /** Changes made before the saved files were read. They run again on top of those. */
  early: SetStateAction<Image[]>[];
  loaded: boolean;
  dirty: boolean;
  /** Several tries did not work. Helm still tries now and then. */
  failed: boolean;
  running?: Promise<void>;
  later?: ReturnType<typeof setTimeout>;
  watchers: Set<() => void>;
}
const boxes = new Map<string, Box>();
const RETRY_LATER_MS = 15_000;

const imagesKey = (env: string, session: string) => `draft-images:${env}:${session}`;
const apply = (images: Image[], change: SetStateAction<Image[]>) => typeof change === 'function' ? change(images) : change;
const tell = (box: Box) => { for (const watcher of box.watchers) watcher(); };

const readImages = (key: string, patient = false) =>
  txn<StoredImage[] | undefined>('kv', 'readonly', store => store.get(key), { patient });
const writeImages = (key: string, images: Image[], patient: boolean) => {
  // Store the bytes once; preview URLs are reconstructed on restore.
  const saved = images.map(({ name, mime, data }) => ({ name, mime, data }));
  return txn<unknown>('kv', 'readwrite', store => (saved.length ? store.put(saved, key) : store.delete(key)) as IDBRequest<unknown>, { patient });
};

function openBox(key: string): Box {
  let box = boxes.get(key);
  if (!box) boxes.set(key, box = { key, images: [], early: [], loaded: false, dirty: false, failed: false, watchers: new Set() });
  return box;
}

/** Read the saved files once, then save every change. The storage misses its time limit on a busy computer, so one miss means nothing. */
function sync(box: Box): Promise<void> {
  clearTimeout(box.later);
  return box.running ??= (async () => {
    let tries = 0;
    while (!box.loaded || box.dirty) {
      try {
        if (!box.loaded) {
          // A failed read must never let new files replace unseen ones, so nothing is written before this.
          const saved = await readImages(box.key, tries === 3);
          box.images = box.early.reduce(apply, (saved ?? []).map(image => ({ ...image, url: `data:${image.mime};base64,${image.data}` })));
          box.early = [];
          box.loaded = true;
        } else {
          box.dirty = false;
          try { await writeImages(box.key, box.images, tries === 3); }
          catch (error) { box.dirty = true; throw error; }
        }
        tries = 0; box.failed = false;
        tell(box);
      } catch (error) {
        if (typeof indexedDB === 'undefined' || ++tries > 3) { box.failed = true; break; }
        if ((error as DOMException)?.name === 'QuotaExceededError') await freeStorage();
        await new Promise(resolve => setTimeout(resolve, 300 * 2 ** (tries - 1)));
      }
    }
  })().finally(() => {
    box.running = undefined;
    if (box.failed && typeof indexedDB !== 'undefined' && (box.watchers.size || box.images.length)) {
      box.later = setTimeout(() => void sync(box), RETRY_LATER_MS);
    }
    tell(box);
    release(box);
  });
}

/** Forget a box that nobody shows and that holds nothing the storage does not. */
function release(box: Box) {
  if (box.watchers.size || box.running || box.images.length && (box.dirty || !box.loaded)) return;
  clearTimeout(box.later);
  if (boxes.get(box.key) === box) boxes.delete(box.key);
}

/** Labels help decide when to warn. Only a successful read can rule out saved files. */
function wordsNameFiles(env: string, session: string) {
  try { return /\[(?:Image #\d+|File: )/.test(loadDraft(env, session)); } catch { return false; }
}

/** Whether the chat still holds unsent images. A failed read says yes: a chat is deleted on this answer. */
export async function holdsDraftImages(env: string, session: string): Promise<boolean> {
  const key = imagesKey(env, session);
  const box = boxes.get(key);
  if (box?.images.length) return true;
  await box?.running;
  if (box?.loaded) return box.images.length > 0;
  if (typeof indexedDB === 'undefined') return false;
  try { return !!(await readImages(key))?.length; }
  catch { return true; }
}

/** Unsent images belong to the chat, even when its page or view closes. */
export function useDraftImages<T extends Image>(env: string, session: string) {
  const key = imagesKey(env, session);
  const box = useMemo(() => openBox(key), [key]);
  // Files that the words name must show before a send. Without such words the box is ready at once.
  const named = useMemo(() => wordsNameFiles(env, session), [env, session]);
  const [, redraw] = useState(0);
  useEffect(() => {
    // A remount can find that the box of this render is already released.
    const shown = openBox(key);
    if (shown !== box) { shown.images = box.images; shown.early = box.early; }
    const watcher = () => redraw(count => count + 1);
    shown.watchers.add(watcher);
    void sync(shown);
    return () => { shown.watchers.delete(watcher); release(shown); };
  }, [key, box]);
  const current = () => boxes.get(key) ?? box;

  const setImages = useCallback((next: SetStateAction<T[]>): Promise<void> => {
    const now = openBox(key), change = next as unknown as SetStateAction<Image[]>;
    now.images = apply(now.images, change);
    if (!now.loaded) now.early.push(change);
    now.dirty = true;
    tell(now);
    void sync(now);
    return Promise.resolve();
  }, [key]);

  const now = current();
  return {
    images: now.images as T[], setImages,
    loading: named && !now.loaded && !now.failed,
    /** Several saves failed: only this page has the files. */
    unsaved: now.failed && now.images.length > 0,
    /** The words name files that the browser does not return. */
    unread: named && now.failed && !now.loaded,
    retry: () => { void sync(current()); },
  };
}

/** Files that only this page has: a reload would lose them. */
export const imagesAtRisk = () => [...boxes.values()].some(box => box.images.length > 0 && (box.dirty || !box.loaded));

/** Wait for pictures still being saved, so a cleanup after them is complete. */
export const settleDraftImages = () => Promise.allSettled([...boxes.values()].map(box => box.running));
/** Signing out: files that are not saved leave memory too. */
export async function forgetDraftImages() {
  for (const box of boxes.values()) { clearTimeout(box.later); box.images = []; box.early = [[]]; }
  await settleDraftImages();
  for (const box of boxes.values()) clearTimeout(box.later);
  boxes.clear();
}
