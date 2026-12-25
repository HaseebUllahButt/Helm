// node scripts/keep-history.mjs [--apply] <Claude config directory> ...
// Only Claude Code has this setting. Codex history.max_bytes controls a
// prompt file, not transcript retention. Never copy transcripts to Helm.
import { linkSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const args = process.argv.slice(2);
const apply = args[0] === '--apply';
if (apply) args.shift();
if (!args.length || args.some(arg => arg.startsWith('-'))) {
  console.error('Run node scripts/keep-history.mjs [--apply] <Claude config directory> ...');
  process.exitCode = 1;
} else {
  for (const dir of args) {
    try { setRetention(dir); }
    catch (error) {
      console.error(`${dir}: ${error.code ?? 'Check the Claude settings file.'}`);
      process.exitCode = 1;
    }
  }
}

function setRetention(dir) {
  const path = join(realpathSync(dir), 'settings.json');
  const file = lstatSync(path, { throwIfNoEntry: false }) ? realpathSync(path) : path;
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error();
  const before = stat ? readFileSync(file, 'utf8') : null;
  const config = JSON.parse(before ?? '{}');
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error();
  const days = config.cleanupPeriodDays;
  if (days !== undefined && (!Number.isInteger(days) || days < 1)) throw new Error();
  const old = days ?? 'default';
  // Six consecutive months can span 184 days.
  if (days >= 184 || !apply) {
    console.log(`${dir}: cleanupPeriodDays = ${old}`);
    return;
  }
  config.cleanupPeriodDays = 184;
  const temp = file + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    if (stat) {
      if (readFileSync(file, 'utf8') !== before) throw new Error('Settings changed');
      renameSync(temp, file);
    } else {
      // A first launch may create settings while this command runs.
      linkSync(temp, file);
    }
  } finally {
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
  }
  console.log(`${dir}: cleanupPeriodDays changed from ${old} to 184. ${days === undefined ? 'Remove the key' : 'Restore the previous value'} in settings.json to undo.`);
}
