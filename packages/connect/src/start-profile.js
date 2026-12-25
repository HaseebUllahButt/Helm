import { rmSync, writeFileSync, existsSync } from 'node:fs';
import { Session } from 'node:inspector';
import { join } from 'node:path';
import { HELM_DIR } from './paths.js';

const PROFILE_MS = 130_000;

/**
 * See what blocks Helm after a start: `touch ~/.helm/profile-next-start`,
 * restart, and read ~/.helm/start.cpuprofile two minutes later. Helm
 * measures itself, because an outside inspector once crashed the live one,
 * and a private copy lacks the chats and tools that cause the block.
 */
export function profileStart({ dir = HELM_DIR, ms = PROFILE_MS } = {}) {
  const asked = join(dir, 'profile-next-start');
  if (!existsSync(asked)) return;
  // Removed first: a start that fails must not be measured again and again.
  rmSync(asked, { force: true });
  const session = new Session();
  session.connect();
  session.post('Profiler.enable');
  session.post('Profiler.setSamplingInterval', { interval: 5_000 });
  session.post('Profiler.start');
  setTimeout(() => session.post('Profiler.stop', (error, result) => {
    session.disconnect();
    if (error) { console.error(`[helm] start profile: ${error.message}`); return; }
    try { writeFileSync(join(dir, 'start.cpuprofile'), JSON.stringify(result.profile), { mode: 0o600 }); }
    catch (err) { console.error(`[helm] start profile: ${err.message}`); }
  }), ms).unref();
}
