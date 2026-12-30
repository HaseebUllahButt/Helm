import { useState } from 'react';
import type { Session } from '../client';
import { Icon } from '../Icon';
import { errorMessage } from '../errors';
import { ErrorBar } from '../ErrorBar';
import { plainProblem, type Problem } from './problem';

// A dismissed alert still has a way back to its details and retry controls.
export function useFailureCard(dismissed: boolean | undefined, offline: boolean, busy: boolean, onDismiss?: () => void) {
  const [expanded, setExpanded] = useState<boolean>();
  if (!onDismiss) return {};
  if (expanded === false || (dismissed && !expanded)) {
    return { show: <button className="linkish" onClick={() => setExpanded(true)}>Show error</button> };
  }
  const hide = dismissed || offline;
  const label = hide ? 'Hide error' : 'Dismiss error';
  return { close: <button className="recovery-x" aria-label={label} title={label} disabled={busy}
    onClick={hide ? () => setExpanded(false) : onDismiss}><Icon name="close" size={14} /></button> };
}

/**
 * The task stopped and was not finished: what happened, in a sentence, and
 * the one thing to do about it. It sits above the message box, where the
 * eye already is when a turn ends, not at the top of a long thread. The
 * original failure stays behind Details.
 */
export function RecoveryCard({ compactAction, recovery, folder, busy, offline, onRetry, onDismiss, onChangeModel, onNewChat, onFolder, onSignIn, autoResume, onAutoResume, numberedDelivery = false, helper = false, account, machine }: {
  /** Named when the account is the problem. */
  account?: string; machine?: string;
  compactAction?: string;
  recovery: NonNullable<Session['recovery']>;
  folder?: string;
  numberedDelivery?: boolean;
  helper?: boolean;
  busy: boolean; offline: boolean;
  /** Absent while there is nothing to retry from here. */
  onRetry?: () => void;
  onDismiss?: () => void;
  onChangeModel?: () => void;
  onNewChat?: (pickFolder: boolean) => void;
  onFolder?: () => void;
  /** This account is signed out, and Helm can open its sign-in here. */
  onSignIn?: () => void;
  autoResume?: boolean; onAutoResume?: (on: boolean) => void;
}) {
  const [details, setDetails] = useState(false);
  const card = useFailureCard(recovery.dismissed, offline, busy, onDismiss);
  if (card.show) return card.show;
  const signedOut = recovery.errorCode === 'account_auth_required';
  const p: Problem = signedOut && onSignIn
    ? { title: 'This account is signed out', action: 'Resume', text: `Sign in${account ? ` to ${account}` : ''}${machine ? ` on ${machine}` : ''}. The chat then goes on by itself.`, raw: recovery.message }
    : plainProblem(recovery.kind, recovery.message, numberedDelivery, helper, { account, machine, signedOut });
  const retry = (compactAction || p.action) && onRetry;
  const text = compactAction === 'Check status'
    ? 'Check whether the agent received this message. Helm will not send it again.' : p.text;
  const changeModel = p.changeModel && onChangeModel;
  const next = p.newChat === 'folder' && onFolder || p.newChat && onNewChat && (() => onNewChat(p.newChat === 'folder'));
  const newChatLabel = p.newChat === 'account' ? 'Use another account' : p.newChat === 'folder' ? 'Choose folder' : 'New chat';
  const tone = recovery.kind === 'error' ? 'bad' : recovery.kind === 'limited' ? 'warn' : 'quiet';
  return (
    <div className={`recovery ${tone}`} role="status">
      <div className="recovery-top">
        <span className="recovery-icon"><Icon name={recovery.kind === 'interrupted' ? 'stop' : recovery.kind === 'restart' ? 'refresh' : 'alert'} size={16} /></span>
        <div className="recovery-copy">
          <b>{p.title}</b>
          <p>{recovery.kind === 'limited' && recovery.resetAt ? `Limit resets ${new Date(recovery.resetAt).toLocaleString()}.${autoResume && !recovery.autoResumeCancelled ? ' Helm continues then.' : ''}` : text}</p>
          {p.newChat === 'folder' && folder && !p.text.includes(folder) && <p className="recovery-folder">{folder}</p>}
          <ErrorBar text={recovery.autoResumeError ? errorMessage(recovery.autoResumeError, { account, machine }) : ''} />
        </div>
        {card.close}
      </div>
      {recovery.kind === 'limited' && onAutoResume && <label className="automation-option"><input type="checkbox" checked={!!autoResume} disabled={busy || offline} onChange={event => onAutoResume(event.target.checked)} /> Continue when the limit resets</label>}
      {details && p.raw && <pre className="recovery-raw">{p.raw}</pre>}
      {(p.raw || retry || changeModel || next) && (
        <div className={`recovery-actions${numberedDelivery ? ' numbered' : ''}`}>
          {p.raw && <button className="ghost" aria-expanded={details} onClick={() => setDetails(!details)}>{details ? 'Hide details' : 'Details'}</button>}
          {changeModel && <button className="ghost" disabled={busy || offline} onClick={changeModel}>Choose model</button>}
          {next && <button className="ghost" onClick={next}>{newChatLabel}</button>}
          {onSignIn && retry && !compactAction && <button className="ghost" disabled={busy || offline} onClick={retry}>{p.action}</button>}
          {onSignIn && <button className="primary" disabled={busy || offline} title={offline ? 'The machine is offline.' : undefined} onClick={onSignIn}>Sign in</button>}
          {retry && !onSignIn && <button className="primary" disabled={busy || offline} title={offline ? 'The machine is offline.' : undefined} onClick={retry}>{compactAction || p.action}</button>}
        </div>
      )}
    </div>
  );
}
