import { useCallback, useEffect, useMemo, useState, type SetStateAction } from 'react';
import { idb, txn } from '../idb';
import { loadDraft } from '../draftStore';

type Image = { name: string; mime: string; data: string; url: string };
type StoredImage = Omit<Image, 'url'>;
// A remounted chat waits for its previous mount's writes before reading.
const writes = new Map<string, Promise<void>>();

const imagesKey = (env: string, session: string) => `draft-images:${env}:${session}`;

const readImages = (key: string) => txn<StoredImage[] | undefined>('kv', 'readonly', store => store.get(key));

/** Each picture has its label in the unsent words, so without one there is nothing to restore. */
function wordsNamePictures(env: string, session: string) {
  try { return /\[Image #\d+\]/.test(loadDraft(env, session)); } catch { return true; }
}

/**
 * The browser's storage misses its time limit on a busy computer, with the
 * pictures still safe in it. Ask again before saying they cannot be restored.
 */
async function restoreImages(env: string, session: string) {
  for (let tries = 0; ; tries++) {
    try { return await readImages(imagesKey(env, session)); }
    catch (error) {
      if (!wordsNamePictures(env, session)) return undefined;
      if (tries >= 3) throw error;
      await new Promise(resolve => setTimeout(resolve, 300 * 2 ** tries));
    }
  }
}

/** Whether the chat still holds unsent images. A failed read says yes: a chat is deleted on this answer. */
export async function holdsDraftImages(env: string, session: string): Promise<boolean> {
  const key = imagesKey(env, session);
  await writes.get(key);
  // Without a database nothing was saved. The image labels in the words still count.
  if (!(await idb())) return false;
  try { return !!(await readImages(key))?.length; }
  catch { return true; }
}

/** Unsent images belong to the chat, even when its page or view closes. */
export function useDraftImages<T extends Image>(env: string, session: string, onError: (message: string) => void) {
  const scope = useMemo(() => ({
    key: imagesKey(env, session), images: [] as T[],
    ready: Promise.resolve(), active: false, pending: 0,
  }), [env, session]);
  const [state, setState] = useState({ scope, images: [] as T[], loading: true, saving: false });

  useEffect(() => {
    let cancelled = false;
    scope.active = true;
    const previous = writes.get(scope.key);
    scope.ready = (async () => {
      try {
        await previous;
        const saved = await restoreImages(env, session);
        if (cancelled) return;
        scope.images = (saved ?? []).map(image => ({ ...image, url: `data:${image.mime};base64,${image.data}` }) as T);
      } catch {
        if (!cancelled) onError('Helm cannot restore saved draft images on this device.');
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
        // Store the bytes once; preview URLs are reconstructed on restore.
        const saved = scope.images.map(({ name, mime, data }) => ({ name, mime, data }));
        if (saved.length) await txn('kv', 'readwrite', store => store.put(saved, scope.key));
        else await txn('kv', 'readwrite', store => store.delete(scope.key));
      } catch {
        if (scope.active) onError('Helm cannot save draft images on this device. Keep this tab open to keep the images.');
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
