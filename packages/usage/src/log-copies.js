import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, statfs, utimes } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { identity, save } from './history.js';
import { jsonlUnder } from './scanners.js';

const DAY = 86_400_000;

async function cleanupDays(home) {
  try {
    const days = JSON.parse(await readFile(join(home, 'settings.json'), 'utf8')).cleanupPeriodDays;
    return Number.isInteger(days) && days > 0 ? days : 30;
  } catch (err) { return err.code === 'ENOENT' ? 30 : null; }
}

// Codex replaces old rollouts with lossless .zst files. It has no transcript
// deletion deadline. A seven-day compression date is not a reason to copy.
export async function copyLogs(dir, profiles, notify, space = statfs) {
  const marker = join(dir, 'low-space');
  async function paused() {
    const { bavail, blocks } = await space(dir);
    const low = bavail * 10 < blocks;
    const warned = await stat(marker).catch(() => null);
    if (low && !warned) {
      save(marker, true);
      notify('low');
    }
    if (!low && warned) {
      await rm(marker);
      notify('clear');
    }
    return low;
  }
  if (await paused()) return;
  const homes = new Set(profiles.filter(p => p.engine === 'claude' && p.home).map(p => p.home));
  for (const home of homes) {
    const days = await cleanupDays(home);
    if (!days) continue;
    const threshold = Date.now() - Math.max(300_000, (days - 14) * DAY);
    for (const path of await jsonlUnder(join(home, 'projects'))) {
      const before = await stat(path).catch(() => null);
      if (!before?.size || before.mtimeMs > threshold) continue;
      const target = join(dir, 'logs', 'claude', identity(home), relative(home, path) + '.gz');
      const previous = await stat(target).catch(() => null);
      if (previous && Math.abs(previous.mtimeMs - before.mtimeMs) < 1) continue;
      if (await paused()) return;
      const tmp = target + '.tmp';
      try {
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await pipeline(createReadStream(path), createGzip(), createWriteStream(tmp, { mode: 0o600, flush: true }));
        const after = await stat(path);
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) continue;
        await utimes(tmp, new Date(), before.mtimeMs / 1000);
        await rename(tmp, target);
      } catch (err) {
        if (err.code === 'ENOSPC') { await paused(); return; }
        if (err.code !== 'ENOENT') console.warn('[helm] Cannot copy a chat log. Helm will try again.');
      } finally { await rm(tmp, { force: true }); }
    }
  }
}
