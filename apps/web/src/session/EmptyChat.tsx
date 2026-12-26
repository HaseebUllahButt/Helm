import { useLayoutEffect, useRef } from 'react';

const folderName = (p = '') => p.replace(/\/+$/, '').split('/').pop() || '~';

/** "claude-opus-5-5" reads as "Opus 5.5"; names that are already words stay as they are. */
const modelName = (m: string) => {
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i.exec(m);
  if (claude) return `${claude[1][0].toUpperCase()}${claude[1].slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`;
  return m;
};

/**
 * What a chat with nothing said yet looks like: a big question over the
 * composer, which sits in the middle of the page instead of at the bottom.
 * The first message sends the composer down to its usual dock (see
 * useDockLift) and this goes away.
 */
export function EmptyChat({ cwd, quick, brain, machine, agent, model, note, still }: {
  cwd?: string; quick?: boolean; brain?: boolean;
  machine: string; agent: string; model?: string;
  /** Said under the question instead of the model, such as that the agent is still starting. */
  note?: React.ReactNode;
  /** Already on screen a moment ago (its starting placeholder showed it), so it does not fade in again. */
  still?: boolean;
}) {
  const folder = !quick && !brain && cwd ? folderName(cwd) : '';
  return (
    <div className={still ? 'empty-chat still' : 'empty-chat'} data-empty-chat>
      <h2 className="empty-chat-title">
        {folder
          ? <>What should we build in <span className="empty-chat-folder" title={cwd}>{folder}</span>?</>
          : quick ? 'Name a project or describe the work.' : brain ? 'What should we work on?' : 'What should we build?'}
      </h2>
      <p className="empty-chat-sub">
        {[machine, agent, model && modelName(model)].filter(Boolean).map((part, i) => (
          <span key={i} className={i ? undefined : 'empty-chat-machine'}>{i > 0 && <span className="empty-chat-dot" aria-hidden> · </span>}{part}</span>
        ))}
        {note}
      </p>
    </div>
  );
}

/**
 * The composer is centred while the chat is empty. When the first message
 * lands it drops to the bottom; this slides it there instead of jumping, and
 * fades the conversation in. Nothing moves for people who ask for less motion.
 */
export function useDockLift(empty: boolean) {
  const anchor = useRef<HTMLSpanElement>(null);
  const was = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!empty && was.current === null) return;
    const parent = anchor.current?.parentElement;
    const dock = parent?.querySelector<HTMLElement>(':scope > .composer-wrap');
    if (!parent || !dock) return;
    const before = was.current;
    if (before !== null && !empty && typeof dock.animate === 'function'
      && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      const delta = before - dock.getBoundingClientRect().top;
      if (Math.abs(delta) > 2) {
        dock.animate([{ transform: `translateY(${delta}px)` }, { transform: 'none' }], { duration: 260, easing: 'cubic-bezier(0.2, 0, 0, 1)' });
        parent.querySelector<HTMLElement>(':scope > .chat-wrap')
          ?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: 'ease-out' });
      }
    }
    was.current = empty ? dock.getBoundingClientRect().top : null;
  });
  return anchor;
}
