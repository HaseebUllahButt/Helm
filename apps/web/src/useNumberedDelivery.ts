import { useEffect, useState } from 'react';
import { numberedDeliveryEnabled } from '@helm/protocol/reliable-input';
import type { Client, Environment } from './client';

export function readNumberedDelivery(client: Client, envId: string) {
  return numberedDeliveryEnabled((method, params, timeout) => client.rpc(envId, method, params, timeout));
}

export function useNumberedDelivery(client: Client, env: Environment) {
  const [enabledFor, setEnabledFor] = useState<string>();
  useEffect(() => {
    let active = true;
    let revision = 0;
    const update = (on: boolean) => setEnabledFor(on ? env.id : undefined);
    const refresh = () => {
      const request = ++revision;
      void readNumberedDelivery(client, env.id).then(on => {
        if (active && request === revision) update(on);
      });
    };
    const off = client.on((machine, kind, payload) => {
      if (machine !== env.id || kind !== 'session.delivery-setting' || typeof payload?.on !== 'boolean') return;
      revision++;
      update(payload.on);
    });
    if (env.online) refresh();
    return () => { active = false; off(); };
  }, [client, env.id, env.online]);
  return env.online && enabledFor === env.id;
}
