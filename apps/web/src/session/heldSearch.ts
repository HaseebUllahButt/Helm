import { findQuery, foldCase, readable } from '@helm/protocol/find';
import { loadCached } from './logCache';

export interface HeldHit { key: string; seq: number; at: number; you: boolean; snippet: string }

/**
 * Search the chats kept on this device, for a machine that is away. Each
 * chat gives its newest message with every word. `keys` are `machine:chat`.
 */
export async function searchHeld(keys: Iterable<string>, query: string, limit: number): Promise<HeldHit[]> {
  const words = findQuery(query).split(' ').filter(Boolean);
  const out: HeldHit[] = [];
  if (!words.length) return out;
  for (const key of keys) {
    const cut = key.indexOf(':');
    const saved = await loadCached(key.slice(0, cut), key.slice(cut + 1));
    if (!saved) continue;
    const texts = new Map<string, string>();
    let best: HeldHit | undefined;
    const look = (text: string, seq: number, at: number, you: boolean) => {
      const plain = readable(text), folded = foldCase(plain);
      if (!words.every(word => folded.includes(word))) return;
      const from = Math.max(0, Math.min(...words.map(word => folded.indexOf(word))) - 40);
      best = { key, seq, at, you, snippet: `${from ? '…' : ''}${plain.slice(from, from + 120)}${plain.length > from + 120 ? '…' : ''}` };
    };
    for (const event of saved.events) {
      if (event.type === 'turn.start') look(String(event.text ?? ''), event.seq, event.at, true);
      else if (event.type === 'item.start' && (event.kind === 'text' || event.kind === 'message')) texts.set(event.id, event.text ?? '');
      else if (event.type === 'item.delta' && texts.has(event.id)) texts.set(event.id, texts.get(event.id)! + (event.text ?? ''));
      else if (event.type === 'item.done' && texts.has(event.id)) { look(texts.get(event.id)!, event.seq, event.at, false); texts.delete(event.id); }
    }
    if (best) out.push(best);
    // Typing and scrolling go on between two chats.
    await new Promise(done => setTimeout(done));
  }
  return out.sort((a, b) => b.at - a.at).slice(0, limit);
}
