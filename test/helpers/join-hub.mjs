import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';

// Use a real invitation. A copied network file has no signed admission
// for the second machine and cannot establish a link between the hubs.
export async function joinHub(t, home, port, laptopPort) {
  const hub = spawn(process.execPath, ['test/hub.mjs', String(port), 'new'], {
    env: { ...process.env, HELM_DIR: home, HELM_DB: join(home, 'hub.sqlite'), NAME: 'vm' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => hub.kill());
  const [line] = await once(hub.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  const { password } = JSON.parse(line);
  const at = `http://127.0.0.1:${port}`;
  const post = async (path, body, token) => {
    const res = await fetch(at + path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    });
    if (!res.ok) throw new Error(`${path} failed with ${res.status}`);
    return res.json();
  };
  const { token } = await post('/api/auth/login', { password, label: 'browser' });
  const { code } = await post('/api/invite', { role: 'pc' }, token);
  const { join: joinNetwork } = await import('../../packages/connect/src/serve.js');
  await joinNetwork({ code, at, name: 'laptop', port: laptopPort });
  return token;
}
