import { useEffect, useState } from 'react';
import type { Client, Environment } from './client';
import { ErrorBar } from './ErrorBar';
import { errorMessage } from './errors';

/** A machine could not read its saved chat list. Closing it closes it on every device. */
export function ChatListNotice({ client, env }: { client: Client; env: Environment }) {
  const [notice, setNotice] = useState<Environment['info']['chatListNotice']>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let left = false;
    // Another device may have closed it since this machine connected.
    client.rpc<Environment['info']>(env.id, 'env.info').then(info => { if (!left) setNotice(info.chatListNotice); }, () => {
      if (!left) setNotice(env.info.chatListNotice);
    });
    return () => { left = true; };
  }, [client, env.id]);
  if (!notice) return null;
  const close = () => client.rpc(env.id, 'env.close-notice', { id: notice.id }).then(() => setNotice(null),
    e => setError(errorMessage(e, { machine: env.name })));
  return <>
    <ErrorBar text={`${env.name}: ${notice.text}`} onClose={() => void close()} />
    <ErrorBar text={error} onClose={() => setError('')} />
  </>;
}
