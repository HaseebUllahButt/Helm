import { useCallback, useEffect, useMemo, useState, type SetStateAction } from 'react';
import { txn } from '../idb';
import { loadDraft } from '../draftStore';

type Image = { name: string; mime: string; data: string; url: string };
type StoredImage = Omit<Image, 'url'>;
// A remounted chat waits for its previous mount's writes before reading.
const writes = new Map<string, Promise<void>>();

const imagesKey = (env: string, session: string) => `draft-images:${env}:${session}`;

const readImages = (key: string, waitForOpen = false) =>
  txn<StoredImage[] | undefined>('kv', 'readonly', store => store.get(key), { waitForOpen });

/** Labels help decide when to warn. Only a successful read can rule out saved files. */
function wordsNameFiles(env: string, session: string) {
  try { return /\[(?:Image #\d+|File: )/.test(loadDraft(env, session)); } catch { return true; }
}

/**
 * The browser's storage misses its time limit on a busy computer, with the
 * pictures still safe in it. Ask again before saying they cannot be restored.
 */
async function restoreImages(key: string) {
  for (let tries = 0; ; tries++) {
    try { return await readImages(key, tries === 3); }
    catch (error) {
      if (tries >= 3 || typeof indexedDB === 'undefined') throw error;
      await new Promise(resolve => setTimeout(resolve, 300 * 2 ** tries));
    }
  }
}

/** Whether the chat still holds unsent images. A failed read says yes: a chat is deleted on this answer. */
export async function holdsDraftImages(env: string, session: string): Promise<boolean> {
  const key = imagesKey(env, session);
  await writes.get(key);
  if (typeof indexedDB === 'undefined') return false;
  try { return !!(await readImages(key))?.length; }
  catch { return true; }
}

/** Unsent images belong to the chat, even when its page or view closes. */
export function useDraftImages<T extends Image>(env: string, session: string, onError: (message: string) => void) {
  const scope = useMemo(() => ({
    key: imagesKey(env, session), images: [] as T[],
    ready: Promise.resolve(), active: false, loaded: false, pending: 0,
  }), [env, session]);
  const [state, setState] = useState({ scope, images: [] as T[], loading: true, saving: false });

  useEffect(() => {
    let cancelled = false;
    scope.active = true;
    const previous = writes.get(scope.key);
    scope.ready = (async () => {
      try {
        await previous;
        const saved = await restoreImages(scope.key);
        // A paste queued before leaving still needs the old files for its append.
        if (cancelled && !scope.pending) return;
        scope.images = (saved ?? []).map(image => ({ ...image, url: `data:${image.mime};base64,${image.data}` }) as T);
        scope.loaded = true;
      } catch {
        if (!cancelled && wordsNameFiles(env, session)) onError('Helm cannot read your saved files. Check browser storage and reload.');
      }
      if (!cancelled) setState({ scope, images: scope.images, loading: false, saving: scope.pending > 0 });
    })();
    return () => { cancelled = true; scope.active = false; };
  }, [scope, env, session, onError]);

  const setImages = useCallback((next: SetStateAction<T[]>): Promise<void> => {
    scope.pending++;
    setState(now => now.scope === scope ? { ...now, saving: true } : now);
    const operation = (writes.get(scope.key) ?? Promise.resolve()).then(async () => {
      await scope.ready;
      scope.images = typeof next === 'function' ? next(scope.images) : next;
      // Show the change now. Waiting for the commit held every pasted
      // picture back behind the browser's storage, which is slow when it
      // is also saving a long chat.
      if (scope.active) setState({ scope, images: scope.images, loading: false, saving: true });
      try {
        // A failed read must never let this view overwrite or delete unseen files.
        if (!scope.loaded) throw new Error('Unread draft files');
        // Store the bytes once; preview URLs are reconstructed on restore.
        const saved = scope.images.map(({ name, mime, data }) => ({ name, mime, data }));
        if (saved.length) await txn('kv', 'readwrite', store => store.put(saved, scope.key));
        else await txn('kv', 'readwrite', store => store.delete(scope.key));
      } catch {
        if (scope.active) onError('Helm cannot save these files. Keep this chat open to keep them.');
      }
      scope.pending--;
      if (scope.active) setState({ scope, images: scope.images, loading: false, saving: scope.pending > 0 });
    });
    writes.set(scope.key, operation);
    void operation.then(() => { if (writes.get(scope.key) === operation) writes.delete(scope.key); });
    return operation;
  }, [scope, onError]);

  return {
    images: state.scope === scope ? state.images : [], setImages,
    loading: state.scope !== scope || state.loading,
    saving: state.scope === scope && state.saving,
  };
}

/** Wait for pictures still being saved, so a cleanup after them is complete. */
export const settleDraftImages = () => Promise.allSettled([...writes.values()]);
