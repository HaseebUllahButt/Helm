import { spawnSync } from 'node:child_process';

const NEEDS = [3, 2, 3];
let ready = null;

/**
 * The rsync that Helm can use. Apple ships one of its own that lacks the
 * options Helm needs, and a background service does not have Homebrew in its
 * PATH, so a Mac also looks where Homebrew puts the full one.
 */
export function rsyncCommand({ platform = process.platform, run = spawnSync } = {}) {
  if (ready && run === spawnSync) return ready;
  const mac = platform === 'darwin';
  let seen = '';
  for (const command of ['rsync', ...(mac ? ['/opt/homebrew/bin/rsync', '/usr/local/bin/rsync'] : [])]) {
    const found = run(command, ['--version'], { encoding: 'utf8' });
    const version = found.status === 0 && /version (\d+)\.(\d+)\.(\d+)/.exec(found.stdout ?? '')?.slice(1).map(Number);
    if (!version) continue;
    const differs = NEEDS.findIndex((part, at) => part !== version[at]);
    if (differs < 0 || version[differs] > NEEDS[differs]) {
      if (run === spawnSync) ready = command;
      return command;
    }
    seen ||= ` (found ${version.join('.')})`;
  }
  throw new Error(mac
    ? 'This Mac needs a newer rsync to copy files. Run: brew install rsync'
    : `Install rsync 3.2.3 or newer on this machine${seen}.`);
}
