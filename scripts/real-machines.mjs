#!/usr/bin/env node
// Try the committed work on a real Mac or a real Windows machine from GitHub.
// It is free for a public project and uses nothing on this computer.
//
//   node scripts/real-machines.mjs                         both machines, every test (about 8 min)
//   node scripts/real-machines.mjs mac test/a.test.mjs     only these tests, on a Mac (about 3 min)
//   node scripts/real-machines.mjs windows                 install, start and sign in again in Windows
//
// It pushes the current commit to a branch of its own, waits, prints what
// failed and removes the branch. The machines are empty: they have no accounts,
// so no real agent runs there. The log is public: never put a secret in it.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const words = process.argv.slice(2);
const machine = ['mac', 'windows', 'both'].includes(words[0]) ? words.shift() : 'both';
const say = (text) => console.log(text);
const stop = (text) => { console.error(text); process.exit(1); };
const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const git = (...args) => run('git', args);

for (const file of words) if (!/^test\/[\w./-]+\.test\.mjs$/.test(file) || !existsSync(file)) stop(`Name a test file such as test/screen.test.mjs, not ${file}.`);
if (words.length && machine !== 'mac') stop('Choose mac to run chosen tests. Windows has one fixed check.');
if (git('status', '--porcelain')) say('Only committed work goes to the machine. Your unsaved changes stay here.');

const repo = /github\.com[^:/]*[:/](.+?)(?:\.git)?$/.exec(git('remote', 'get-url', 'origin'))?.[1];
if (!repo) stop('The origin of this checkout is not on GitHub.');
/** GitHub's network can drop a call, so a read is tried again. */
async function api(path, ...more) {
  for (let left = 5; ; left--) {
    try { return run('gh', ['api', `repos/${repo}/${path}`, ...more]); }
    catch (error) { if (!left) stop(`GitHub did not answer: ${String(error.stderr || error.message).trim()}`); await sleep(5000); }
  }
}

// The names of the tests travel in the message of a commit with the same files.
const head = git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Try this on a real machine', '-m', words.join('\n') || 'Every test');
const branch = `real/${machine}/${randomBytes(4).toString('hex')}`;
const clean = () => { try { git('push', '--quiet', 'origin', '--delete', branch); } catch { console.error(`Delete the branch ${branch} on GitHub.`); } };
for (let left = 3; ; left--) {
  try { git('push', '--quiet', 'origin', `${head}:refs/heads/${branch}`); break; }
  catch (error) { if (!left) stop(`GitHub did not take the work: ${String(error.stderr || error.message).trim()}`); await sleep(5000); }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { clean(); process.exit(130); });
let bad = 0;
try {
  let id;
  for (let i = 0; i < 24 && !id; i++) { await sleep(5000); id = await api(`actions/runs?branch=${encodeURIComponent(branch)}`, '--jq', '.workflow_runs[0].id // empty'); }
  if (!id) throw new Error('GitHub did not start the machine.');
  say(`Running: https://github.com/${repo}/actions/runs/${id}`);
  while (await api(`actions/runs/${id}`, '--jq', '.status') !== 'completed') await sleep(20_000);
  const jobs = JSON.parse(await api(`actions/runs/${id}/jobs`, '--jq', '[.jobs[] | {id, name, conclusion}]'));
  for (const job of jobs) {
    if (job.conclusion === 'skipped') continue;
    if (job.conclusion !== 'success') bad = 1;
    say(`\n${job.name}: ${job.conclusion}`);
    const log = (await api(`actions/jobs/${job.id}/logs`, '--allow-escape-sequences')).split('\n')
      .map(line => line.replace(/^\S+Z /, '').replace(/\x1b\[[0-9;]*m/g, '').trimEnd());
    const from = log.findIndex(line => /failing tests:/.test(line));
    say(log.filter((line, at) => /^(ℹ|✔ (the whole|Ubuntu|Helm|A )|✖|test at |##\[error\])/.test(line)
      || from >= 0 && at > from && !/^\s+at |^\s*$/.test(line)).join('\n'));
  }
} catch (error) { console.error(error.message); bad = 1; } finally { clean(); }
process.exit(bad);
