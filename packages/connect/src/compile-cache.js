import module from 'node:module';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HELM_DIR } from './paths.js';

/**
 * Keep the compiled form of Helm's own code between runs.
 *
 * Every update restarts Helm, and compiling its modules was the longest
 * single block of a start. Node checks each saved file against the source,
 * so an updated file is compiled anew. Only code loaded after this module
 * runs is covered: bin/helm.js loads the service on demand, which is most
 * of it. Set here and not as NODE_COMPILE_CACHE, which every agent and
 * every command it runs would inherit.
 */
const DIR = join(HELM_DIR, 'compile-cache');
const KEEP_MS = 14 * 24 * 3600_000;

try { module.enableCompileCache?.(DIR); } catch { /* an older Node, or a full disk: compile as before */ }

/** Write it now: a service that is killed never gets to do it on exit. Then drop files of old releases. */
export function saveCompileCache(now = Date.now()) {
  try { module.flushCompileCache?.(); } catch { /* the next start compiles again */ }
  try {
    for (const name of readdirSync(DIR, { recursive: true })) {
      const file = join(DIR, name), st = statSync(file);
      // One still in use is written again by the next start.
      if (st.isFile() && now - st.mtimeMs > KEEP_MS) rmSync(file, { force: true });
    }
  } catch { /* none saved */ }
}
