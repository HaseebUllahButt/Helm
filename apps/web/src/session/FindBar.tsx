import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { findQuery } from '@helm/protocol/find';
import type { Client, Environment } from '../client';
import { Icon } from '../Icon';
import { heldHits, type Hit } from './chatFind';
import type { Turn } from './types';

const ASK_AFTER_MS = 120;
/** No answer yet: show what this device has meanwhile. */
const HELD_AFTER_MS = 1200;

/**
 * Find words in the whole chat. The machine looks through its saved log, so
 * messages that are not on this device are found too. A machine that is away
 * cannot look: then the messages on this device are searched, and the bar says so.
 */
export function FindBar({ client, env, sessionId, turns, partial, visit, onGo, onClose }: {
  client: Client; env: Environment; sessionId: string;
  /** The messages on this device, and whether the chat has more than these. */
  turns: Turn[]; partial: boolean;
  /** Goes up each time the owner asks for this bar again. */
  visit: number;
  /** Show this match; false when it cannot be shown. */
  onGo: (hit: Hit, nth: number, words: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ words: string; hits: Hit[]; note: string } | null>(null);
  const [at, setAt] = useState(-1);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus({ preventScroll: true }); input.current?.select(); }, [visit]);

  const words = findQuery(query);
  const held = useRef(turns);
  held.current = turns;
  const go = useRef(onGo);
  go.current = onGo;
  const turn = useRef(0);
  const total = useMemo(() => found?.hits.reduce((sum, hit) => sum + hit.count, 0) ?? 0, [found]);

  const show = useCallback(async (hits: Hit[], index: number, wanted: string) => {
    let nth = index, hit: Hit | undefined;
    for (hit of hits) { if (nth < hit.count) break; nth -= hit.count; }
    if (!hit) return;
    const mine = ++turn.current;
    setAt(index);
    const slow = setTimeout(() => { if (mine === turn.current) setBusy(true); }, 250);
    try { await go.current(hit, nth, wanted); }
    finally { clearTimeout(slow); if (mine === turn.current) setBusy(false); }
  }, []);

  // A new message can hold the words too: look again when one arrives.
  const count = turns.length, last = turns.at(-1)?.done?.status;
  const shown = useRef<{ words: string; sum: number; device: boolean } | null>(null);
  useEffect(() => {
    if (!words) { turn.current++; setFound(null); setAt(-1); setBusy(false); shown.current = null; return; }
    let stale = false;
    let early: ReturnType<typeof setTimeout> | undefined;
    const put = (hits: Hit[], note: string) => {
      const sum = hits.reduce((n, hit) => n + hit.count, 0);
      const before = shown.current;
      shown.current = { words, sum, device: hits[0]?.at !== undefined };
      setFound({ words, hits, note });
      // The same words again: stay at the same match. The device holds the end
      // of the chat, so its matches count from the end. New words start at the newest one.
      if (before?.words === words && before.sum) {
        setAt(now => Math.max(Math.min(before.device && !shown.current?.device ? now + sum - before.sum : now, sum - 1), sum ? 0 : -1));
      } else if (sum) void show(hits, sum - 1, words); else setAt(-1);
    };
    const timer = setTimeout(async () => {
      let hits: Hit[], note = '';
      const here = () => heldHits(held.current, words);
      if (env.online && shown.current?.words !== words) early = setTimeout(() => put(here(), `Helm is searching the rest of the chat on ${env.name}.`), HELD_AFTER_MS);
      if (!env.online) { hits = here(); note = `${env.name} is away. Helm searched only the messages on this device.`; }
      else {
        try {
          const reply = await client.rpc<{ hits: [number, number][] }>(env.id, 'session.find', { id: sessionId, query: words }, 20_000);
          hits = reply.hits.map(([seq, n]) => ({ seq, count: n }));
        } catch (error) {
          hits = here();
          note = !partial ? '' : (error as { code?: string })?.code === 'unknown_method' || /unknown method/i.test(String(error))
            ? `Helm searched only the messages on this device. Update Helm on ${env.name} to search the whole chat.`
            : `${env.name} did not answer. Helm searched only the messages on this device.`;
        }
      }
      if (stale) return;
      clearTimeout(early);
      put(hits, note);
    }, ASK_AFTER_MS);
    return () => { stale = true; clearTimeout(timer); clearTimeout(early); };
  }, [words, client, env.id, env.online, sessionId, count, last]);

  const current = found?.words === words ? found : null;
  const step = (by: 1 | -1) => {
    if (current && total) void show(current.hits, (Math.max(at, 0) + by + total) % total, words);
  };
  return (
    <div className="find-bar" role="search" aria-label="Find in chat" onKeyDown={e => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
    }}>
      <div className="find-row">
        <Icon name="search" size={16} />
        <input ref={input} value={query} onChange={e => setQuery(e.target.value)} placeholder="Find in chat" aria-label="Find in chat"
          autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false} enterKeyHint="search"
          onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); step(e.shiftKey ? -1 : 1); } }} />
        <span className="find-count" role="status">{!words ? '' : !current ? '…' : !total ? 'No matches' : `${at + 1} of ${total}`}</span>
        <button type="button" className="iconbtn" disabled={!total} onClick={() => step(-1)} aria-label="Previous match" title="Previous match (Shift Enter)"><Icon name="up" size={16} /></button>
        <button type="button" className="iconbtn" disabled={!total} onClick={() => step(1)} aria-label="Next match" title="Next match (Enter)"><Icon name="down" size={16} /></button>
        <button type="button" className="iconbtn" onClick={onClose} aria-label="Close find" title="Close (Esc)"><Icon name="close" size={16} /></button>
      </div>
      {(busy || current?.note) && <p className="find-note" role="status">{busy ? 'Helm is loading the message.' : current?.note}</p>}
    </div>
  );
}
