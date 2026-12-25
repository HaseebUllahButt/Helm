import { basename } from 'node:path';
import { BULK_SKIP_DIRS } from './bulk-transfer.js';

export const GIT_SEND_FILES = ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];
export const GIT_IGNORED_FILES = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard'];

/** Select Git paths eligible for a streamed send and its task baseline. */
export function selectedGitPaths(files, ignored) {
  const allowed = new Set(files.split('\0').filter(Boolean));
  for (const path of ignored.split('\0')) {
    if (/^\.env/i.test(basename(path)) && !path.split('/').some(name => BULK_SKIP_DIRS.includes(name))) allowed.add(path);
  }
  return allowed;
}
