import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

export function initTestRepo(dir) {
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  // Set the local commit identity without starting Git twice more per repo.
  appendFileSync(join(dir, '.git', 'config'), '\n[user]\n\temail = t@t\n\tname = t\n');
}
