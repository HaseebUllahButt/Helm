import { parentPort, workerData } from 'node:worker_threads';
import { join } from 'node:path';
import { limitWindows } from '@helm/protocol/limits';
import { copyLogs } from '@helm/usage/log-copies';
import { History } from '@helm/usage/history';
import { limitFacts, scanHistory } from '@helm/usage/history-scan';
import { resetCredits } from './codex-limits.js';

const { dir, machine } = workerData;
const history = await new History(join(dir, 'history'), machine).open();
let nextCopy = 0;
parentPort.on('message', async ({ profiles, changes, account, time, windows, resets }) => {
  if (!profiles) {
    await history.append(limitFacts(account, time, windows, resets));
    return;
  }
  if (Date.now() >= nextCopy) {
    await copyLogs(history.dir, profiles, message => parentPort.postMessage(message))
      .catch(() => console.warn('[helm] Cannot check chat log copies. Helm will try again.'));
    nextCopy = Date.now() + 60 * 60_000;
  }
  await scanHistory(history, { dir, profiles, changes, windows: limitWindows, resets: resetCredits });
  await history.compress();
  parentPort.postMessage('done');
});
