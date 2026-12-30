import { Worker } from 'node:worker_threads';
import { accountOf } from '@helm/usage';
import { identity, label } from '@helm/usage/history';
import { accountKey } from './settings.js';
import { loadProfiles } from './profiles.js';
import { HELM_DIR } from './paths.js';

// Send only the fields needed for local history. The profile can also
// contain credentials, and the internal account key can contain a command.
export function startHistory(machine, sessions, notify) {
  const { limits } = sessions;
  const changes = new Map();
  const changed = ({ id, deleted, engineSessionId, engine, model, engineModel, cwd, profileId }) => {
    changes.set(id, { id, deleted, engineSessionId, engine, model, engineModel, cwd, profileId });
  };
  sessions.on('session', changed);
  let worker, timer, stopped = false;
  const accounts = new Map();
  const reading = (key, time, windows, resets) => {
    worker?.postMessage({ account: accounts.get(key) ?? identity(key), time, windows, resets });
  };
  limits.onReading = reading;
  const scan = () => {
    try {
      const profiles = [], homes = new Map();
      for (const p of loadProfiles()?.profiles ?? []) {
        const key = accountKey(p);
        const home = ['claude', 'codex'].includes(p.engine) ? accountOf(p).slice(p.engine.length + 1) : null;
        const account = homes.get(p.engine + home) ?? label(p.id);
        if (home) homes.set(p.engine + home, account);
        accounts.set(key, account);
        profiles.push({ id: p.id, engine: p.engine, account, home, windows: limits.windows(p), resets: limits.resets.get(key) });
      }
      if (stopped) return;
      if (!worker) {
        worker = new Worker(new URL('./usage-worker.js', import.meta.url), { workerData: { dir: HELM_DIR, machine } });
        worker.on('message', message => {
          if (stopped) return;
          if (message === 'done') timer = setTimeout(scan, 60_000).unref();
          else notify(message);
        });
        worker.on('error', () => console.warn('[helm] Cannot save usage history. Helm will try again.'));
        worker.on('exit', () => {
          worker = null;
          if (!stopped) timer = setTimeout(scan, 60_000).unref();
        });
        worker.unref();
      }
      worker.postMessage({ profiles, changes: [...changes.values()] });
      changes.clear();
    } catch {
      if (!stopped) timer = setTimeout(scan, 60_000).unref();
    }
  };
  scan();
  return () => {
    stopped = true;
    clearTimeout(timer);
    sessions.off('session', changed);
    delete limits.onReading;
    return worker?.terminate();
  };
}
