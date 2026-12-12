import { lazy, Suspense } from 'react';
import { Client, type Environment, type Session, type NativeAgent } from '../client';
import { useDialog } from '../useDialog';
import { BackIcon, Icon } from '../Icon';
import { Subagents } from './Subagents';
import type { GitStatus } from './gitStatus';
import type { TeamMember } from './TeamSummary';

// The Git panel (graph, diffs, pull requests, pipeline) is its own chunk: it
// loads the first time the Git button is tapped, not with every chat.
const ChangesPanel = lazy(() => import('./Changes').then((m) => ({ default: m.ChangesPanel })));

/** Git and the canvas have their own buttons in the chat header; this panel is the agents. */
export type DetailsTab = 'agents' | 'changes';

export function ThreadDetails({ client, env, machines, session, tab, git, gitCwd = session.cwd, reloadGit, onClose, onOpen, onOpenNative, reviewAttention = false, onNativeAttention, nativeOnly = false, team }: {
  client: Client; env: Environment; session: Session; tab: DetailsTab;
  /** Every machine: helpers can run on another one. */
  machines?: Environment[];
  /** The helpers the chat already holds: the panel shows them at once, then reads them again. */
  team?: TeamMember[];
  git: GitStatus | null; reloadGit: () => void; onClose: () => void;
  /** Where Git is read: the chat's folder, or the project it edited when its folder is not one. */
  gitCwd?: string;
  /** A terminal CLI Helm cannot start helpers for: only the helpers it ran itself. */
  nativeOnly?: boolean;
  onOpen?: (session: Session, envId?: string, main?: boolean) => void; onOpenNative?: (agent: NativeAgent, main?: boolean) => void; reviewAttention?: boolean; onNativeAttention?: () => void;
}) {
  const ref = useDialog(onClose);
  if (tab === 'changes' && git?.repo) return <div className="thread-details-back" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="thread-details git-details" ref={ref} role="dialog" aria-modal="true" aria-label="Git" tabIndex={-1}>
      <Suspense fallback={<div className="details-content"><p className="note">Opening Git…</p></div>}>
        <ChangesPanel client={client} env={env} cwd={gitCwd} sessionId={session.id} status={git} reload={reloadGit} onClose={onClose} onOpen={onOpen} />
      </Suspense>
    </div>
  </div>;
  if (tab === 'changes') return <div className="thread-details-back" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="thread-details" ref={ref} role="dialog" aria-modal="true" aria-label="Git" tabIndex={-1}>
      <div className="details-heading"><div><h2>Git</h2><p>{env.name} · {session.quick ? 'sketch' : session.cwd}</p></div><button className="iconbtn" aria-label="Back to chat" onClick={onClose}><BackIcon /></button></div>
      <div className="details-content">
        <p className="note">{!gitCwd ? 'This chat has no Git project folder.'
          : !env.online ? `${env.name} is offline.`
          : git?.error ? `Helm cannot read Git: ${git.error}`
            : !git ? 'Reading Git…'
              : 'This folder is not a Git project.'}</p>
      </div>
    </div>
  </div>;
  return <div className="thread-details-back" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="thread-details" ref={ref} role="dialog" aria-modal="true" aria-label="Agents" tabIndex={-1}
      onKeyDown={(event) => {
        // Up and Down walk the agents from anywhere in the panel, Enter opens
        // the one in focus. Text fields and lists keep their own arrows.
        if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || (event.target as HTMLElement).closest('input, textarea, select')) return;
        const tasks = [...event.currentTarget.querySelectorAll<HTMLElement>('button.delegation-task')];
        if (!tasks.length) return;
        event.preventDefault();
        const at = tasks.indexOf(document.activeElement as HTMLElement);
        const down = event.key === 'ArrowDown';
        tasks[at < 0 ? (down ? 0 : tasks.length - 1) : (at + (down ? 1 : tasks.length - 1)) % tasks.length].focus();
      }}>
      <div className="details-heading"><div><h2>Agents</h2><p>{env.name} · {session.title}</p></div><button className="iconbtn" aria-label="Close agents" onClick={onClose}><Icon name="close" size={18} /></button></div>
      <div className="details-content">
        <Subagents embedded team={team} nativeOnly={nativeOnly} onNativeAttention={onNativeAttention} reviewAttention={reviewAttention} client={client} env={env} machines={machines} parent={session} onClose={onClose} onOpen={onOpen} onOpenNative={onOpenNative} />
      </div>
    </div>
  </div>;
}
