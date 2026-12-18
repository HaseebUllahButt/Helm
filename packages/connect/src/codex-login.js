import { randomUUID } from 'node:crypto';
import { materialize } from './profiles.js';
import { accountKey } from './settings.js';
import { authStatuses, probeAuth } from './auth.js';
import { CodexServer } from './drivers/codex.js';

// Offer one sign-in per account. A wrapper may select a different home
// through its arguments, which the Codex app server cannot safely infer.
const eligible = p => p.engine === 'codex' && !p.disabled && !p.wraps && !p.envFrom?.length && p.source !== 'local-model';

export function codexSignIns(found, usable) {
  const seen = new Set(usable.map(accountKey));
  const choices = [];
  for (const profile of found) {
    if (!eligible(profile) || seen.has(accountKey(profile))) continue;
    seen.add(accountKey(profile));
    choices.push({ id: profile.id, label: profile.label || profile.id });
  }
  return choices;
}

// A separate server owns the challenge. Never expose tokens, raw errors,
// or another device's code through a profile list or a chat transcript.
const active = new Map();
export async function codexLogin(profiles, caller, { profileId, action, id }) {
  const profile = profiles.find(p => p.id === profileId && eligible(p));
  if (!profile || !caller) throw new Error('Choose an installed Codex account.');
  const key = accountKey(profile);
  const current = active.get(key);
  if (action !== 'start') {
    if (!current || current.id !== id || current.caller !== caller) return { state: 'expired' };
    if (action === 'cancel') {
      current.finish('cancelled');
      return { state: 'cancelled' };
    }
    if (action !== 'status') throw new Error('Unknown Codex sign-in action.');
    return { state: current.state };
  }
  if (current?.state === 'checking') throw new Error('Codex is checking the account. Try again shortly.');
  if (current?.state === 'waiting') {
    if (current.caller !== caller) throw new Error('Another device is connecting Codex. Wait for it to finish.');
    return current.ready;
  }
  const spec = materialize(profile);
  const server = new CodexServer(spec.cmd, spec.env, () => {});
  const flow = { id: randomUUID(), caller, state: 'waiting' };
  active.set(key, flow);
  const listener = {
    push() {},
    serverExited() { finish('failed'); },
    onLoginCompleted(event) {
      if (!flow.loginId || event?.loginId !== flow.loginId || flow.state !== 'waiting') return;
      finish(event.success ? 'checking' : 'failed');
      if (flow.state === 'checking') void verify();
    },
  };
  async function verify() {
    const states = await authStatuses([profile], { refresh: true, waitMs: 10_000 });
    flow.state = states.get(profileId) === 'authenticated' ? 'done' : 'failed';
  }
  const timeout = setTimeout(() => finish('expired'), 15 * 60_000);
  timeout.unref();
  function finish(state) {
    if (flow.state !== 'waiting') return;
    flow.state = state;
    clearTimeout(timeout);
    flow.ready = null;
    if (flow.loginId && ['cancelled', 'expired'].includes(state)) {
      void server.call('account/login/cancel', { loginId: flow.loginId }, 3000);
    }
    server.detach(listener);
    setTimeout(() => {
      if (active.get(key) === flow) active.delete(key);
    }, 120_000).unref();
  }
  flow.finish = finish;
  flow.ready = (async () => {
    try {
      const status = await probeAuth(profile);
      if (status === 'authenticated') {
        finish('checking');
        await verify();
        return { state: flow.state };
      }
      if (status !== 'unauthenticated') throw new Error();
      server.attach(listener);
      await server.ensure();
      const { result } = await server.call('account/login/start', { type: 'chatgptDeviceCode' }, 20_000);
      if (flow.state !== 'waiting' || result?.type !== 'chatgptDeviceCode' ||
          result.verificationUrl !== 'https://auth.openai.com/codex/device' ||
          !result.loginId || typeof result.userCode !== 'string' || !/^[A-Z0-9-]{6,24}$/i.test(result.userCode)) throw new Error();
      flow.loginId = result.loginId;
      return { state: 'waiting', id: flow.id, code: result.userCode };
    } catch {
      finish('failed');
      throw new Error('Codex could not get a code. Check the connection and update Codex, then try again.');
    }
  })();
  return flow.ready;
}
