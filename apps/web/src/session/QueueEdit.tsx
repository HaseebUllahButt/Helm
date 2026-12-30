import { errorMessage } from '../errors';
import { useRef, useState, type FormEvent } from 'react';
import { Sheet } from '../Modal';
import { Icon } from '../Icon';
import { IMAGE_ACCEPT, looksLikeImage, prepareImage, pastedFiles } from './image';
import type { Turn } from './types';
import { ErrorBar } from '../ErrorBar';

type Image = { filename: string; mime: string; data: string };

/**
 * Editing a message still waiting in the queue: its words and its pictures.
 * Pictures can be added (button or paste), removed, and are labelled the way
 * the composer labels them, so "[Image #2]" still means the second one.
 */
export function QueueEdit({ turn, busy, onCancel, onSave }: {
  turn: Turn; busy?: boolean; onCancel: () => void;
  onSave: (text: string, attachments: Image[]) => void;
}) {
  const [text, setText] = useState(turn.text);
  const [images, setImages] = useState<Image[]>(() => (turn.attachments ?? [])
    .filter((a) => a.data).map((a) => ({ filename: a.filename, mime: a.mime, data: a.data! })));
  const [error, setError] = useState('');
  const [preparing, setPreparing] = useState(false);
  const pendingImages = useRef(0);
  const box = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);

  const add = async (files: File[]) => {
    const picked = files.filter(looksLikeImage);
    if (!picked.length || busy) return;
    pendingImages.current += 1;
    setPreparing(true);
    setError('');
    try {
      const at = box.current?.selectionStart ?? text.length;
      const ready: Image[] = [];
      for (const f of picked) {
        try { const p = await prepareImage(f); ready.push({ filename: p.name, mime: p.mime, data: p.data }); }
        catch (e: any) { setError(`${f.name}: ${errorMessage(e)}`); }
      }
      if (!ready.length) return;
      const labels = ready.map((_, i) => `[Image #${images.length + i + 1}]`).join(' ');
      setImages((now) => [...now, ...ready]);
      setText((now) => {
        const pre = now.slice(0, at), post = now.slice(at);
        return `${pre}${pre && !/\s$/.test(pre) ? ' ' : ''}${labels}${/^\s/.test(post) ? '' : ' '}${post}`;
      });
    } finally {
      pendingImages.current -= 1;
      setPreparing(pendingImages.current > 0);
    }
  };
  const remove = (index: number) => {
    const gone = index + 1;
    setImages((now) => now.filter((_, i) => i !== index));
    setText((now) => now.replace(new RegExp(`\\[Image #${gone}\\] ?`, 'g'), '')
      .replace(/\[Image #(\d+)\]/g, (label, n) => Number(n) > gone ? `[Image #${Number(n) - 1}]` : label));
  };
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || pendingImages.current) return;
    if (text.trim() || images.length) onSave(text.trim(), images);
  };

  return (
    <Sheet onClose={onCancel} label="Edit waiting message">
      <form onSubmit={submit}>
        <div className="modal-title">Edit waiting message</div>
        {images.length > 0 && (
          <div className="attach-previews">
            {images.map((a, i) => (
              <span key={i} className="attach-preview" title={`[Image #${i + 1}] ${a.filename}`}>
                <img src={`data:${a.mime};base64,${a.data}`} alt={`Image #${i + 1}`} />
                <button type="button" onClick={() => remove(i)} aria-label={`Remove image #${i + 1}`}><Icon name="close" size={12} /></button>
              </span>
            ))}
          </div>
        )}
        <textarea ref={box} className="modal-input" aria-label="Edit waiting message" value={text} rows={5} maxLength={32000}
          onChange={(event) => setText(event.target.value)}
          onPaste={(event) => {
            const files = pastedFiles(event.clipboardData).filter(looksLikeImage);
            if (files.length) { event.preventDefault(); void add(files); }
          }} />
        {preparing && <p className="note" role="status">Preparing images…</p>}
        <ErrorBar text={error} onClose={() => setError('')} />
        <div className="modal-actions">
          <button type="button" className="ghost queue-edit-add" disabled={busy || preparing} onClick={() => file.current?.click()}>
            <Icon name="image" size={14} /> Add image
          </button>
          <input ref={file} type="file" accept={IMAGE_ACCEPT} multiple hidden onChange={(e) => { if (e.target.files?.length) void add(Array.from(e.target.files)); e.target.value = ''; }} />
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="submit" className="primary" disabled={busy || preparing || (!text.trim() && !images.length)}>{busy ? '…' : 'Save'}</button>
        </div>
      </form>
    </Sheet>
  );
}
