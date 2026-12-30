import { useSyncExternalStore } from 'react';
import { findQuery, foldCase, places, readable } from '@helm/protocol/find';
import type { HelmEvent, Turn } from './types';

/** A message a search found. `seq` is its number in the machine's log. */
export type Landing = { seq: number; words: string[]; visit: number };

/**
 * Where the next opened chat must land. The search box says it, the chat
 * reads it: it is not part of the page's address, so Back and a reload keep
 * the reader's own place.
 */
const landings = new Map<string, Landing>();
const heard = new Set<() => void>();
let visits = 0;
export function landOn(env: string, id: string, seq: number, query: string) {
  landings.set(`${env}:${id}`, { seq, words: findQuery(query).split(' ').filter(Boolean), visit: ++visits });
  for (const tell of heard) tell();
}
export const landed = (env: string, id: string) => { landings.delete(`${env}:${id}`); };
const listen = (tell: () => void) => { heard.add(tell); return () => { heard.delete(tell); }; };
export const useLanding = (env: string, id: string) => useSyncExternalStore(listen, () => landings.get(`${env}:${id}`));

/** Words to mark on screen. `item` is a reply, else `turn` is a message you sent. */
export type Mark = {
  item?: string; turn: string; needles: string[]; visit: number;
  /** Which of the matches in this message is the one the owner is at. */
  nth: number;
  /** Mark it for a moment only, and nothing else on screen. */
  brief?: boolean;
};

/** The message on screen that a log event became. */
export function messageOf(turns: Turn[], event: HelmEvent | undefined, words: string[]): Pick<Mark, 'item' | 'turn'> | null {
  if (event?.type === 'item.done') {
    for (const turn of turns) if (turn.items.some(item => item.id === event.id)) return { item: event.id, turn: turn.id };
  }
  if (event?.type === 'turn.start') {
    const turn = turns.find(t => t.id === (event.turnId ?? String(event.seq)) || !!event.inputId && t.id === event.inputId);
    if (turn?.text) return { turn: turn.id };
  }
  // The agent repeated your message and Helm shows one of the two, or the
  // log was written again since the search: the nearest message with the words.
  const says = (text: string) => { const said = foldCase(readable(text)); return words.every(word => said.includes(word)); };
  const near = (at?: number) => Math.abs((at ?? 0) - (event?.at ?? Infinity));
  let best: (Pick<Mark, 'item' | 'turn'> & { off: number }) | null = null;
  for (const turn of turns) {
    if (turn.text && says(turn.text) && (!best || near(turn.at) <= best.off)) best = { turn: turn.id, off: near(turn.at) };
    for (const item of turn.items) {
      if (item.kind === 'text' && item.text && says(item.text) && (!best || near(item.doneAt ?? item.startedAt) <= best.off)) best = { turn: turn.id, item: item.id, off: near(item.doneAt ?? item.startedAt) };
    }
  }
  return best && { turn: best.turn, item: best.item };
}

/** A message with the words: the machine names it by `seq`, this device by its place. */
export type Hit = { count: number; seq?: number; at?: Pick<Mark, 'item' | 'turn'> };

/** The words in the messages this device holds, oldest first. */
export function heldHits(turns: Turn[], query: string): Hit[] {
  const needle = findQuery(query), out: Hit[] = [];
  const add = (text: string, at: Hit['at']) => {
    const count = places(foldCase(readable(text)), needle).length;
    if (count) out.push({ count, at });
  };
  for (const turn of turns) {
    if (turn.text) add(turn.text, { turn: turn.id });
    for (const item of turn.items) if (item.kind === 'text') add(item.text, { turn: turn.id, item: item.id });
  }
  return out;
}

/** Each place the words stand in a drawn message, in reading order. */
export function rangesIn(node: Element, needles: string[]): Range[] {
  const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, {
    acceptNode: text => (text.parentElement?.closest('button, summary, style, script, .codehead, .visually-hidden') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  // One string for the whole message, spaces folded, and where each letter is.
  let said = '';
  const from: [Text, number][] = [];
  let block: Element | null = null;
  for (let text = walk.nextNode() as Text | null; text; text = walk.nextNode() as Text | null) {
    const own = text.parentElement!.closest('p, li, pre, td, th, h1, h2, h3, h4, h5, h6, blockquote, div');
    if (own !== block && said && !said.endsWith(' ')) { said += ' '; from.push([text, 0]); }
    block = own;
    for (let i = 0; i < text.data.length; i++) {
      const space = /\s/.test(text.data[i]);
      if (space && said.endsWith(' ')) continue;
      said += space ? ' ' : text.data[i]; from.push([text, i]);
    }
  }
  const folded = foldCase(said);
  return needles.flatMap(needle => places(folded, needle).map(at => {
    const range = document.createRange(), end = from[at + needle.length - 1];
    range.setStart(...from[at]); range.setEnd(end[0], end[1] + 1);
    return range;
  })).sort((a, b) => a.compareBoundaryPoints(Range.START_TO_START, b));
}

type Marks = { set: (name: string, marks: unknown) => void; delete: (name: string) => void };
const marks = () => (globalThis.CSS as unknown as { highlights?: Marks } | undefined)?.highlights;
/** Colour words without a change to the page. An old browser marks nothing and still scrolls to the message. */
export function paint(all: Range[], now: Range[]) {
  const board = marks(), Highlight = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => { priority: number } }).Highlight;
  if (!board || !Highlight) return;
  board.set('helm-find', new Highlight(...all));
  const top = new Highlight(...now);
  top.priority = 1;
  board.set('helm-find-now', top);
}
export const unpaint = () => { marks()?.delete('helm-find'); marks()?.delete('helm-find-now'); };
