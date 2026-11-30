import { useCallback, useEffect, useState } from 'react';
import type { Client } from '../client';
import { errorMessage } from '../errors';
import { Sheet } from '../Modal';

/** One tab of the chat's browser (browser.list). */
type Tab = { id: string; url: string; title?: string; asleep?: boolean; window?: boolean; held?: { by: 'owner' | 'handoff'; note?: string } };

/**
 * The browser tabs of one chat. The owner brings a tab to the front, holds
 * it (the agent's steps wait until they give it back), or closes it.
 */
export function BrowserTabs({ client, env, sessionId, online, onClose }: {
  client: Client; env: string; sessionId: string; online: boolean; onClose: () => void;
}) {
  const [tabs, setTabs] = useState<Tab[] | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try { setTabs((await client.rpc<{ tabs: Tab[] }>(env, 'browser.list', { id: sessionId }, 30_000)).tabs ?? []); setError(''); }
    catch (e) { setTabs([]); setError(errorMessage(e)); }
  }, [client, env, sessionId]);
  useEffect(() => { if (online) void load(); else setTabs([]); }, [load, online]);
  const act = async (key: string, method: string, params: Record<string, unknown>) => {
    setBusy(key); setError('');
    try { await client.rpc(env, method, { id: sessionId, ...params }, 60_000); await load(); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(''); }
  };
  const closeAll = async () => {
    setBusy('all'); setError('');
    try { for (const tab of tabs ?? []) await client.rpc(env, 'browser.close', { id: sessionId, tabId: tab.id }, 60_000); }
    catch (e) { setError(errorMessage(e)); }
    await load(); setBusy('');
  };

  return (
    <Sheet label="Browser tabs" onClose={onClose}>
      <div className="modal-title">Browser tabs</div>
      {!online && <div className="modal-body">The machine is offline. Its tabs show when it is back.</div>}
      {online && tabs === null && <div className="modal-body">Reading the tabs…</div>}
      {online && tabs?.length === 0 && !error && <div className="modal-body">This chat has no browser tabs.</div>}
      {!!tabs?.length && (
        <div className="rows browser-tabs">
          {tabs.map((tab) => (
            <div className="row" key={tab.id}>
              <span className="grow">
                <span className="rt"><span className="rt-text">{tab.title || tab.url}</span></span>
                <span className="rm">
                  {tab.held ? (tab.held.by === 'handoff' ? `The agent waits for you${tab.held.note ? `: ${tab.held.note}` : ''}` : 'You hold this tab. The agent waits.')
                    : tab.asleep ? 'Asleep' : tab.url}
                </span>
              </span>
              <span className="browser-tab-actions">
                {!tab.asleep && tab.window && <button className="ghost" disabled={!!busy} onClick={() => void act(`show-${tab.id}`, 'browser.show', { tabId: tab.id })}>Show</button>}
                {!tab.asleep && tab.window && (
                  <button className="ghost" aria-pressed={!!tab.held} disabled={!!busy}
                    title={tab.held ? 'Give the tab back to the agent' : 'Hold the tab: the agent waits until you give it back'}
                    onClick={() => void act(`hold-${tab.id}`, 'browser.hold', { tabId: tab.id, held: !tab.held })}>
                    {tab.held ? 'Give back' : 'Hold'}
                  </button>
                )}
                <button className="ghost" disabled={!!busy} onClick={() => void act(`close-${tab.id}`, 'browser.close', { tabId: tab.id })}>Close</button>
              </span>
            </div>
          ))}
        </div>
      )}
      {error && <div className="error" role="alert">{error}</div>}
      <div className="modal-actions">
        {!!tabs?.length && <button className="ghost destructive" disabled={!!busy} onClick={() => void closeAll()}>{busy === 'all' ? 'Closing…' : 'Close all'}</button>}
        <button className="primary" onClick={onClose}>Done</button>
      </div>
    </Sheet>
  );
}
