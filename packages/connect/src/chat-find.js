import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { stripBrief } from '@helm/protocol/brief';
import { findQuery, foldCase, places, readable } from '@helm/protocol/find';
import { EVENTS_DIR } from './events.js';
import { extractSearchEvents } from './search-native.js';

const BLOCK = 1024 * 1024;
const TAIL = 64;
/** The chats searched last stay read, so each next letter asks memory only. */
const KEEP_CHATS = 2;
const KEEP_MS = 5 * 60_000;

/**
 * Every message of one chat that holds the words typed.
 *
 * The search over all chats (search-index.js) keeps the first line or two of
 * the last few hundred messages. This reads the whole log of the one chat
 * the owner looks at, once, and then only what was added.
 */
export class ChatFind {
  #dir; #chats = new Map(); #reading = new Map(); #timer = null;
  constructor({ dir = EVENTS_DIR } = {}) { this.#dir = dir; }

  /** [[seq, how many times]], oldest first. */
  async find(id, query) {
    const needle = findQuery(query);
    if (!needle) return [];
    // One reader at a time for each chat: two would add the same lines twice.
    const work = (this.#reading.get(id) ?? Promise.resolve()).catch(() => {}).then(() => this.#read(id));
    this.#reading.set(id, work);
    let chat;
    try { chat = await work; } finally { if (this.#reading.get(id) === work) this.#reading.delete(id); }
    const hits = [];
    for (const entry of chat.entries) {
      const count = places(entry.text, needle).length;
      if (count) hits.push([entry.seq, count]);
    }
    return hits;
  }

  #keep(id, chat) {
    this.#chats.delete(id);
    this.#chats.set(id, chat);
    while (this.#chats.size > KEEP_CHATS) this.#chats.delete(this.#chats.keys().next().value);
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#chats.clear(), KEEP_MS);
    this.#timer.unref?.();
  }

  async #read(id) {
    const fresh = () => ({ file: '', offset: 0, tail: Buffer.alloc(0), entries: [], open: new Map() });
    let file;
    try { file = await open(join(this.#dir, `${id}.jsonl`), 'r'); }
    catch (error) { if (error.code === 'ENOENT') return fresh(); throw error; }
    try {
      const info = await file.stat();
      const at = async (position, length) => {
        const bytes = Buffer.alloc(length);
        const { bytesRead } = await file.read(bytes, 0, length, position);
        return bytes.subarray(0, bytesRead);
      };
      let chat = this.#chats.get(id);
      const same = chat && chat.file === `${info.dev}:${info.ino}` && info.size >= chat.offset
        && chat.tail.equals(await at(chat.offset - chat.tail.length, chat.tail.length));
      // The log was cut or written again: read all of it.
      if (!same) chat = { ...fresh(), file: `${info.dev}:${info.ino}` };
      let want = BLOCK;
      while (chat.offset < info.size) {
        const bytes = await at(chat.offset, Math.min(want, info.size - chat.offset));
        const end = bytes.lastIndexOf(10) + 1;
        if (!end) {
          // One line longer than the block, or a last line still being written.
          if (bytes.length < want) break;
          want *= 2; continue;
        }
        want = BLOCK;
        const block = bytes.subarray(0, end);
        this.#lines(chat, block);
        chat.offset += end;
        chat.tail = Buffer.from(block.subarray(Math.max(0, end - TAIL)));
        await new Promise(resolve => setImmediate(resolve));
      }
      this.#keep(id, chat);
      return chat;
    } finally { await file.close(); }
  }

  #lines(chat, block) {
    const parsed = (text) => { try { this.#note(chat, JSON.parse(text)); } catch { /* a damaged line */ } };
    const rows = extractSearchEvents(block);
    if (!rows) { for (const line of block.toString('utf8').split('\n')) if (line) parsed(line); return; }
    for (const [event, from, to] of rows) {
      if (!event) { parsed(block.toString('utf8', from, to)); continue; }
      if (from != null && chat.open.has(event.id)) event.text = JSON.parse(block.toString('utf8', from, to));
      this.#note(chat, event);
    }
  }

  #note(chat, e) {
    const { entries } = chat;
    switch (e?.type) {
      case 'turn.start': {
        const text = foldCase(readable(stripBrief(String(e.text ?? ''))));
        if (!text) return;
        // A message is saved when it is sent and again when the agent repeats it.
        const last = entries.at(-1);
        if (last?.you && last.text === text) last.seq = e.seq;
        else entries.push({ seq: e.seq, you: true, text });
        return;
      }
      case 'item.start':
        if (e.kind === 'text' || e.kind === 'message') chat.open.set(e.id, []);
        return;
      case 'item.delta': if (typeof e.text === 'string') chat.open.get(e.id)?.push(e.text); return;
      case 'item.done': {
        const parts = chat.open.get(e.id);
        if (!parts) return;
        chat.open.delete(e.id);
        const text = foldCase(readable(parts.join('')));
        if (text) entries.push({ seq: e.seq, text });
        return;
      }
      case 'history.reset': chat.entries = []; chat.open.clear(); return;
      default:
    }
  }
}
