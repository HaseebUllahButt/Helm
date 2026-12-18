import { useCallback, useEffect, useRef, useState } from 'react';
import type { Client } from './client';
import { original, parseHeader, type HeaderStyle } from './SidebarSunset';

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

  useEffect(() => {
    let stopped = false;
    const sync = async () => {
      const { version, pending, look } = current.current;
      try {
        const record = pending ? await publish(look, pending)
          : (await client.rpc<{ record?: SavedHeader }>('', 'sidebar.get', { version })).record;
        if (!stopped && record) take(record);
      } catch { /* offline or an older hub: retry on the next connection */ }
    };
    const off = client.on((env, kind, payload) => {
      if (kind === 'connection' && payload.online) void sync();
      if (!env && kind === 'sidebar') take(payload);
    });
    if (client.connected) void sync();
    return () => { stopped = true; off(); };
  }, [client, take, publish]);

  const save = async (look: HeaderStyle) => {
    if (!client.connected) {
      take({ look, version: current.current.version, pending: 'offline' });
      return;
    }
    take(await publish(look));
  };
  return { header: header.look, save };
}

// The editor can keep a previous photo while previewing another scene.
function shared(look: HeaderStyle) {
  return look.scene === 'photo' ? look : { ...look, photo: undefined };
}
