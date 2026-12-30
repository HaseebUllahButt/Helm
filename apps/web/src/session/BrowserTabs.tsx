import { useCallback, useEffect, useState } from 'react';
import type { Client, Session } from '../client';
import { errorMessage } from '../errors';
import { Sheet } from '../Modal';
import { useLiveInterval } from '../useLiveInterval';
import { ErrorBar } from '../ErrorBar';

/** One tab of the chat's browser (browser.list). */
type Tab = { id: string; url: string; title?: string; asleep?: boolean; window?: boolean; held?: { by: 'owner' | 'handoff'; note?: string } };

/** A chat Helm keeps a record of can have browser tabs; a found CLI chat or a terminal pane cannot. */
export const hasBrowserTabs = (s: Session) => !/^(pane:|found:)/.test(s.id);

/**
 * The browser tabs of one chat. The owner brings a tab to the front, holds
 * it (the agent's steps wait until they give it back), or closes it. The
 * list follows the agent: a tab it opens or closes shows here at once.
 */
export function BrowserTabs({ client, env, sessionId, title, online, onClose }: {
  client: Client; env: string; sessionId: string; title?: string; online: boolean; onClose: () => void;
}) {
  const [tabs, setTabs] = useState<Tab[] | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [said, setSaid] = useState('');
  const load = useCallback(async () => {
    try { setTabs((await client.rpc<{ tabs: Tab[] }>(env, 'browser.list', { id: sessionId }, 30_000)).tabs ?? []); setError(''); }
    catch (e) { setTabs((old) => old ?? []); setError(errorMessage(e)); }
  }, [client, env, sessionId]);
  useEffect(() => { if (online) void load(); else setTabs([]); }, [load, online]);
  // The agent opens and closes tabs while the list is open.
  useLiveInterval(online && !busy ? 3000 : null, () => void load(), [load]);
  const act = async (key: string, method: string, params: Record<string, unknown>, done = '') => {
    setBusy(key); setError(''); setSaid('');
    try { await client.rpc(env, method, { id: sessionId, ...params }, 60_000); setSaid(done); await load(); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(''); }
  };
  const closeAll = async () => {
    setBusy('all'); setError(''); setSaid('');
    try { for (const tab of tabs ?? []) await client.rpc(env, 'browser.close', { id: sessionId, tabId: tab.id }, 60_000); }
    catch (e) { setError(errorMessage(e)); }
    await load(); setBusy('');
  };
  const name = (tab: Tab) => tab.title || tab.url;

  return (
    <Sheet label="Browser tabs" onClose={onClose}>
      <div className="modal-title">Browser tabs</div>
      {title && <p className="note browser-tabs-chat">{title}</p>}
      {!online && <div className="modal-body">The machine is offline. Its tabs show when it is back.</div>}
      {online && tabs === null && <div className="modal-body">Reading the tabs…</div>}
      {online && tabs?.length === 0 && !error && <div className="modal-body">This chat has no browser tabs.</div>}
      {!!tabs?.length && (
        <div className="rows browser-tabs">
          {tabs.map((tab) => (
            <div className={`row${tab.held ? ' held' : ''}`} key={tab.id}>
              <span className="grow">
                <span className="rt"><span className="rt-text">{name(tab)}</span></span>
                <span className="rm">
                  {tab.held ? (tab.held.by === 'handoff' ? `The agent waits for you${tab.held.note ? `: ${tab.held.note}` : ''}` : 'You hold this tab. The agent waits.')
                    : tab.asleep ? 'Asleep. It opens again when the agent uses it.' : tab.url}
                </span>
              </span>
              <span className="browser-tab-actions">
                {!tab.asleep && tab.window && (
                  <button className="ghost" disabled={!!busy} onClick={() => void act(`show-${tab.id}`, 'browser.show', { tabId: tab.id }, `"${name(tab)}" is in front in your browser.`)}>
                    {busy === `show-${tab.id}` ? 'Showing…' : 'Show'}
                  </button>
                )}
                {!tab.asleep && tab.window && tab.held?.by !== 'handoff' && (
                  <button className="ghost" aria-pressed={!!tab.held} disabled={!!busy}
                    title={tab.held ? 'Give the tab back to the agent' : 'Hold the tab: the agent waits until you give it back'}
                    onClick={() => void act(`hold-${tab.id}`, 'browser.hold', { tabId: tab.id, held: !tab.held }, tab.held ? 'The agent has the tab again.' : 'You hold the tab. The agent waits until you give it back.')}>
                    {busy === `hold-${tab.id}` ? 'Wait…' : tab.held ? 'Give back' : 'Hold'}
                  </button>
                )}
                <button className="ghost" disabled={!!busy} onClick={() => void act(`close-${tab.id}`, 'browser.close', { tabId: tab.id })}>
                  {busy === `close-${tab.id}` ? 'Closing…' : 'Close'}
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
      {said && !error && <div className="modal-body" role="status">{said}</div>}
      <ErrorBar text={error} onClose={() => setError('')} />
      <div className="modal-actions">
        {!!tabs?.length && <button className="ghost destructive" disabled={!!busy} onClick={() => void closeAll()}>{busy === 'all' ? 'Closing…' : 'Close all'}</button>}
        <button className="primary" onClick={onClose}>Done</button>
      </div>
    </Sheet>
  );
}
