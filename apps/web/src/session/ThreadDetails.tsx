import { Client, type Environment, type Session, type NativeAgent } from '../client';
import { useDialog } from '../useDialog';
import { Icon } from '../Icon';
import { Subagents } from './Subagents';
import type { TeamMember } from './TeamSummary';

/** This panel is the agents. 'changes' opens Git beside the chat instead (chatPanels.ts). */
export type DetailsTab = 'agents' | 'changes';

export function ThreadDetails({ client, env, machines, session, onClose, onOpen, onOpenNative, reviewAttention = false, onNativeAttention, nativeOnly = false, team }: {
  client: Client; env: Environment; session: Session;
  /** Every machine: helpers can run on another one. */
  machines?: Environment[];
  /** The helpers the chat already holds: the panel shows them at once, then reads them again. */
  team?: TeamMember[];
  onClose: () => void;
  /** A terminal CLI Helm cannot start helpers for: only the helpers it ran itself. */
  nativeOnly?: boolean;
  onOpen?: (session: Session, envId?: string) => void; onOpenNative?: (agent: NativeAgent) => void; reviewAttention?: boolean; onNativeAttention?: () => void;
}) {
  const ref = useDialog(onClose);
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
