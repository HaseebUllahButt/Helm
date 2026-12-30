import { parentPort, workerData } from 'node:worker_threads';
import { join } from 'node:path';
import { limitWindows } from '@helm/protocol/limits';
import { History } from '@helm/usage/history';
import { limitFacts, scanHistory } from '@helm/usage/history-scan';
import { resetCredits } from './codex-limits.js';

const { dir, machine } = workerData;
const history = await new History(join(dir, 'history'), machine).open();
parentPort.on('message', async ({ profiles, account, time, windows, resets }) => {
  if (!profiles) {
    history.append(limitFacts(account, time, windows, resets));
    return;
  }
  await scanHistory(history, { dir, profiles, windows: limitWindows, resets: resetCredits });
  await history.compress();
  parentPort.postMessage('done');
});
