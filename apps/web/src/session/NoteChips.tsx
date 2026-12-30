import { useState } from 'react';
import { Icon } from '../Icon';
import { useHeld } from '../keep';
import { UnsavedNote } from '../UnsavedNote';
import { noteLines, noteName, readyNotes, useNotes, type NoteStore } from './diffNotes';

/** The notes on diff lines that go with the next message. Tap one to read or change it. */
export function NoteChips({ store }: { store: NoteStore }) {
  const notes = readyNotes(useNotes(store));
  const unsaved = useHeld(store.key);
  const [open, setOpen] = useState<string | null>(null);
  // While it is open its words can be empty for a moment; it stays until it closes.
  const all = useNotes(store).filter((n) => !n.draft);
  const shown = all.find((n) => n.id === open);
  if (!notes.length && !shown) return null;
  const close = () => { if (shown && !shown.text.trim()) store.remove(shown.id); setOpen(null); };
  return <div className="note-chips">
    <div className="thread-reference-chips">{(shown && !notes.includes(shown) ? [...notes, shown] : notes).map((n) => <span key={n.id} className={`note-chip${n.id === open ? ' on' : ''}`}>
      <button aria-expanded={n.id === open} title={n.text} onClick={() => { if (n.id === open) close(); else { close(); setOpen(n.id); } }}><Icon name="chat" size={12} />{noteName(n)}</button>
      <button className="note-chip-x" aria-label={`Remove note: ${noteName(n)}`} title="Remove note" onClick={() => { store.remove(n.id); if (open === n.id) setOpen(null); }}><Icon name="close" size={11} /></button>
    </span>)}</div>
    {shown && <div className="note-open">
      <p>{shown.path} · {noteLines(shown).toLowerCase()}</p>
      <pre>{shown.code.split('\n').slice(0, 6).join('\n')}</pre>
      <textarea aria-label="Note" rows={2} autoFocus value={shown.text} onChange={(e) => store.put({ ...shown, text: e.target.value })}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }} />
    </div>}
    <UnsavedNote className="in-slab" words={unsaved} />
  </div>;
}
