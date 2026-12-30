import { lazy, Suspense, useEffect, useRef, type ComponentProps, type ReactNode } from 'react';
import { useDialog } from '../useDialog';
import { BackIcon, Icon } from '../Icon';
import type { GitStatus } from './gitStatus';
import { DOCK_WIDTH, SideDock } from './SideDock';

// The Git panel (graph, diffs, pull requests, pipeline) is its own chunk: it
// loads the first time the Git button is tapped, not with every chat.
const ChangesPanel = lazy(() => import('./Changes').then((m) => ({ default: m.ChangesPanel })));

/** Git beside the chat, so the owner reads the change and writes to the agent at the same time. On a phone it is the whole screen. */
export function GitDock({ wide, git, onClose, ...panel }: Omit<ComponentProps<typeof ChangesPanel>, 'status' | 'docked'> & { wide: boolean; git: GitStatus | null }) {
  const { env, cwd, working, reload } = panel;
  // The agent edits while the owner reads: keep the list as new as the files.
  const again = useRef(reload); again.current = reload;
  useEffect(() => {
    if (!working || !env.online) return;
    const timer = setInterval(() => { if (!document.hidden) again.current(); }, 5000);
    return () => clearInterval(timer);
  }, [working, env.online]);
  const body = git?.repo
    ? <Suspense fallback={<DockNote title="Git" docked={wide} onClose={onClose}>Opening Git…</DockNote>}>
      <ChangesPanel {...panel} status={git} docked={wide} onClose={onClose} />
    </Suspense>
    : <DockNote title="Git" sub={`${env.name}${cwd ? ` · ${cwd}` : ''}`} docked={wide} onClose={onClose}>
      {!cwd ? 'This chat has no Git project folder.'
        : !env.online ? `${env.name} is offline.`
        : git?.error ? `Helm cannot read Git: ${git.error}`
        : !git ? 'Reading Git…'
        : 'This folder is not a Git project.'}
    </DockNote>;
  return wide
    ? <SideDock label="Git" widthKey={DOCK_WIDTH} className="git-dock" share={0.5} escapeCloses onClose={onClose}>{body}</SideDock>
    : <GitScreen onClose={onClose}>{body}</GitScreen>;
}

function GitScreen({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const ref = useDialog(onClose);
  return <div className="thread-details-back" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="thread-details git-details" ref={ref} role="dialog" aria-modal="true" aria-label="Git" tabIndex={-1}>{children}</div>
  </div>;
}

/** The cross of a dock. The desktop window has its own cross in this corner: there the dock shows its panel icon instead. */
export function DockClose({ name, icon, onClose }: { name: string; icon: 'git' | 'terminal'; onClose: () => void }) {
  return <button className="iconbtn canvas-close" aria-label={`Close ${name}`} title={`Close ${name} (Esc)`} onClick={onClose}>
    <Icon name="close" size={17} className="when-page" /><Icon name={icon} size={17} className="when-window" />
  </button>;
}

function DockNote({ title, sub, docked, onClose, children }: { title: string; sub?: string; docked: boolean; onClose: () => void; children: ReactNode }) {
  return <div className="changes">
    <div className="bar">
      {!docked && <button className="iconbtn back" aria-label="Back to chat" onClick={onClose}><BackIcon /></button>}
      <div className="titles"><h1>{title}</h1>{sub && <span className="sub">{sub}</span>}</div>
      {docked && <DockClose name="Git" icon="git" onClose={onClose} />}
    </div>
    <p className="note git-dock-note">{children}</p>
  </div>;
}
