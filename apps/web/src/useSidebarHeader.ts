import { useCallback, useEffect, useRef, useState } from 'react';
import type { Client } from './client';
import { original, parseHeader, scenes, type HeaderStyle } from './SidebarSunset';

interface SavedHeader {
  look: HeaderStyle;
  version: string;
  pending?: 'legacy' | 'offline';
}
const legacyKey = 'helm.sidebar.header';

function cached(key: string): SavedHeader {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null');
    if (typeof saved?.version === 'string') return { ...saved, look: parseHeader(saved.look) };
    // A photo chosen before sharing existed stays private until the owner saves it.
    const old = JSON.parse(localStorage.getItem(legacyKey) || 'null');
    if (old) {
      const look = parseHeader(old);
      return { look, version: '', pending: look.scene === 'photo' ? undefined : 'legacy' };
    }
  } catch { /* the hub still has the saved choice */ }
  return { look: original, version: '' };
}

export function useSidebarHeader(client: Client, scope: string) {
  const key = legacyKey + ':' + scope;
  const [header, setHeader] = useState(() => cached(key));
  const current = useRef(header);
  const take = useCallback((next?: SavedHeader) => {
    if (!next || next.version < current.current.version) return;
    const saved = { version: next.version, look: parseHeader(next.look), pending: next.pending };
    try {
      localStorage.setItem(key, JSON.stringify(saved));
      localStorage.removeItem(legacyKey);
    } catch {
      if (saved.pending) throw new Error('Connect to Helm to save the sidebar.');
    }
    current.current = saved;
    setHeader(saved);
  }, [key]);

  const publish = useCallback(async (look: HeaderStyle, pending?: SavedHeader['pending']) => {
    const seen = current.current.version;
    const reply = await client.rpc<{ record?: SavedHeader; version?: string }>('', 'sidebar.set', {
      look: shared(look), seen, ...(pending ? { base: seen, legacy: pending === 'legacy' } : {}),
    });
    if (reply.record) return reply.record;
    if (!reply.version) throw new Error('Cannot save the sidebar.');
    return { look, version: reply.version };
  }, [client]);

  // Write a save to this device before sending it. A phone can suspend the
  // page or drop the socket between the tap and the hub's answer.
  const save = async (look: HeaderStyle) => {
    try { take({ look, version: current.current.version, pending: 'offline' }); }
    catch (error) {
      if (!client.connected) throw error;
      take(await publish(look));
      return;
    }
    if (!client.connected) return;
    const sent = current.current;
    try {
      const reply = await publish(look);
      if (sent === current.current || !current.current.pending) take(reply);
    } catch { /* The saved copy is retried after a lost connection or reload. */ }
  };

  useEffect(() => {
    let stopped = false;
    let checking = false;
    const sync = async () => {
      if (!client.connected) return;
      checking = true;
      const start = current.current;
      const { version, pending, look } = start;
      try {
        const record = pending ? await publish(look, pending)
          : (await client.rpc<{ record?: SavedHeader }>('', 'sidebar.get', { version })).record;
        if (!stopped && record && current.current === start) take(record);
      } catch { /* A locked phone may resume with a dead socket. */ }
      finally { checking = false; }
    };
    const resume = () => { if (!document.hidden) void sync(); };
    const off = client.on((env, kind, payload) => {
      if (kind === 'connection' && payload.online) void sync();
      // A pending write gets the winning version in its own reply.
      if (!env && kind === 'sidebar' && !current.current.pending) take(payload);
    });
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    // A missed push must not leave an open window stale until the next login.
    // Unchanged versions cost just the version string, even for photos.
    const timer = setInterval(() => { if (!checking) resume(); }, 15_000);
    void sync();
    return () => {
      stopped = true;
      off();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
    };
  }, [client, take, publish]);

  const status = header.pending ? 'Waiting to sync' : header.version ? 'Saved' : '';
  return { header: header.look, save, label: [scenes[header.look.scene].name, status].filter(Boolean).join(' · ') };
}

// The editor can keep a previous photo while previewing another scene.
function shared(look: HeaderStyle) {
  return look.scene === 'photo' ? look : { ...look, photo: undefined };
}
