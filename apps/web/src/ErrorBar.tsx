import { useEffect, useState } from 'react';
import { Icon } from './Icon';

/**
 * An error in a chat, with a button that closes it. Without `onClose` the
 * bar hides this text itself, until the error clears or changes. Keep it
 * mounted with an empty text, or it forgets what was closed.
 */
export function ErrorBar({ text, onClose, className = '' }: { text?: string; onClose?: () => void; className?: string }) {
  const [closed, setClosed] = useState('');
  useEffect(() => { if (!text) setClosed(''); }, [text]);
  if (!text || text === closed) return null;
  return <div className={`error closable ${className}`} role="alert">
    <span>{text}</span>
    <button type="button" aria-label="Close error" title="Close" onClick={onClose ?? (() => setClosed(text))}><Icon name="close" size={14} /></button>
  </div>;
}
