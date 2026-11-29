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
    if (env.online) void readNumberedDelivery(client, env.id).then(on => {
      if (active) setEnabledFor(on ? env.id : undefined);
    });
    return () => { active = false; };
  }, [client, env.id, env.online]);
  return env.online && enabledFor === env.id;
}
