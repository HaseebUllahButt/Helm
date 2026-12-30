import { useEffect, useRef, useState } from 'react';
import { ErrorBar, type ErrorAction } from './ErrorBar';

const QUIET_MS = 5000;

/** True only after `on` stayed true this long: a problem that Helm repairs by itself never shows. */
export function useLasting(on: boolean, ms = QUIET_MS) {
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (!on) { setLasting(false); return; }
    const timer = setTimeout(() => setLasting(true), ms);
    return () => clearTimeout(timer);
  }, [on, ms]);
  return on && lasting;
}

/** One visit gets one note. The words and files stay in memory in every chat. */
let said = false;

/**
 * The browser does not save the words or files of this box. The owner can
 * still send them, so this is one quiet line, not an error.
 */
export function UnsavedNote({ words = false, files = false, unread = false, onRetry, className = 'floating' }: {
  words?: boolean; files?: boolean;
  /** Files that an earlier visit saved are there, but the browser does not return them. */
  unread?: boolean; onRetry?: () => void; className?: string;
}) {
  const lasting = useLasting(words || files);
  const mine = useRef(false);
  const show = lasting && (mine.current || !said);
  useEffect(() => { if (show) { mine.current = true; said = true; } }, [show]);
  const action: ErrorAction | undefined = unread && onRetry ? { label: 'Try again', run: onRetry } : undefined;
  return <ErrorBar calm className={className} action={action} text={unread ? 'Helm cannot open the files you added here before.'
    : show ? `This browser cannot save your ${files ? 'files' : 'words'}. Send ${files ? 'them' : 'your message'} before you close Helm.` : ''} />;
}
