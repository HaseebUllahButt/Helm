import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { sweep } from '../scripts/test-cleanup.mjs';
import { baseline, baselineTree, checkout, copyPath, git, linkDependencies, pictureData } from './support/delivery-baseline.mjs';

const reporter = new URL('./support/main-suite-reporter.mjs', import.meta.url).href;

async function run(t, executable, args, cwd, env, output) {
  const log = createWriteStream(output);
  const proc = spawn(executable, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.pipe(log, { end: false });
  let stderr = '';
  proc.stderr.on('data', data => { stderr = (stderr + data).slice(-12_000); });
  const exit = await new Promise((resolve, reject) => {
    proc.once('error', reject);
    proc.once('close', (code, signal) => resolve({ code, signal }));
  }).finally(async () => {
    await new Promise(resolve => log.end(resolve));
    const left = await sweep(env.TMPDIR);
    if (left.length) t.diagnostic(`Stopped ${left.length} programs the test left running in ${cwd}.`);
  });
  return { ...exit, stderr };
}

function privateEnv(dir, browser) {
  const home = join(dir, 'home');
  const helm = join(home, '.helm');
  const temp = join(home, 'tmp');
  mkdirSync(helm, { recursive: true });
  mkdirSync(temp);
  writeFileSync(join(helm, 'config.json'), JSON.stringify({ version: 1, newMessageDelivery: false }));
  const env = { ...process.env };
  for (const name of ['CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'NODE_TEST_CONTEXT', 'SSH_AUTH_SOCK',
    'HELM_SESSION_ID', 'HELM_CWD', 'HELM_PROFILE_ID', 'HELM_ENGINE', 'HELM_PROCS_SOCKET',
    'HELM_TERMINALS_SOCKET', 'HELM_NATIVE_SOCKET', 'XDG_RUNTIME_DIR']) delete env[name];
  return { ...env, HOME: home, USERPROFILE: home, TMPDIR: temp, XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'), XDG_STATE_HOME: join(home, '.local/state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    PLAYWRIGHT_BROWSERS_PATH: env.PLAYWRIGHT_BROWSERS_PATH ?? dirname(dirname(dirname(chromium.executablePath()))),
    HELM_TEST_CHROMIUM: browser ?? '', HELM_DIR: helm, HELM_DB: join(helm, 'hub.sqlite'),
    HELM_SSH_DIR: join(home, '.ssh'), HELM_NO_SERVICE: '1', HELM_NO_SYSTEMD_RUN: '1',
    HELM_NO_UPDATE: '1', HELM_NO_SCOPES: '1' };
}

async function suite(t, repo, state, browser, files) {
  const output = join(state, 'cases.ndjson');
  const result = await run(t, process.execPath, ['--test', '--test-concurrency=2',
    // The deadline applies to the entire file, including files with many
    // separate installs. Both lanes get the same time to complete.
    '--test-timeout=300000', '--test-force-exit', '--test-reporter=' + reporter, ...files], repo, privateEnv(state, browser), output);
  assert.equal(result.signal, null, result.stderr);
  const results = new Map();
  const emitted = new Set();
  const selected = new Set(files);
  const lines = createInterface({ input: createReadStream(output), crlfDelay: Infinity });
  for await (const line of lines) {
    const { file, name, line: row, column, ...entry } = JSON.parse(line);
    const path = relative(repo, file);
    if (!selected.has(path)) continue;
    emitted.add(path);
    results.set(JSON.stringify([path, row, column, name]), entry);
  }
  assert.ok(results.size, result.stderr || 'The test runner did not report any cases.');
  for (const file of files) assert.ok(emitted.has(file), `No report for ${file}. ${result.stderr}`);
  t.diagnostic(`${repo.endsWith('/main') ? 'Main' : 'Branch'} ran ${files.length} files and reported ${results.size} cases.`);
  return results;
}

// These main assertions expect a matching history entry to hide the failed
// send. The kept fix leaves that card available, so detaching it times out.
const allowedHistoryCases = new Set([
  'a matching delivery before a lost reply confirms that send only',
  'a matching delivery after a lost reply confirms that send only',
  'a late attached-message confirmation keeps newer writing and removes the sent image draft',
]);

function keptFix([file, , , name], entry) {
  const error = entry?.error ?? '';
  if ((file === 'test/browser/failed-send.test.mjs' && allowedHistoryCases.has(name)
      && error.includes("locator('.failed-send') to be detached"))
      || (file === 'test/browser/delivery-recovery.test.mjs' && name === 'a late turn clears a final failure held only in memory'
        && error.includes("locator('.failed-delivery') to be detached"))) {
    return 'Keep a failed send when an optimistic transcript entry appears.';
  }
}

async function checkPictureRejection(t, main) {
  const load = repo => import(pathToFileURL(join(repo, 'packages/connect/src/session-attachments.js')).href);
  const [before, after] = await Promise.all([load(main), load(checkout)]);
  for (const picture of [
    { filename: 'photo.png', mime: 'image/png', data: 'cGhvdG8=' },
    { filename: 'second.jpg', mime: 'image/jpeg', data: pictureData },
  ]) {
    assert.deepEqual(before.acceptImages([picture]), [picture]);
    const type = picture.mime.slice('image/'.length).toUpperCase();
    assert.throws(() => after.acceptImages([picture]), {
      code: 'image_type', deliveryNotSent: true,
      message: `Helm cannot read ${picture.filename} as ${type}. Save the picture as JPEG or PNG and attach it again.`,
    });
  }
  t.diagnostic('Allowed · Refuse a bad picture before it reaches the agent.');
}

function describe(key) {
  const [path, line, , name] = JSON.parse(key);
  return `${path}${line ? ':' + line : ''} · ${name}`;
}

test('main tests that pass on main also pass with delivery off', async t => {
  const root = mkdtempSync(join(tmpdir(), 'off-suite-'));
  const main = join(root, 'main');
  const branch = join(root, 'branch');
  baselineTree(t, main);
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const oldPaths = git('ls-tree', '-r', '--name-only', '-z', baseline, 'test').split('\0').filter(Boolean);
  const available = new Set(git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0'));
  const isPresent = name => available.has(name) && existsSync(join(checkout, name));
  const oldTests = oldPaths.filter(name => name.endsWith('.test.mjs'));
  const files = oldTests.filter(isPresent);
  assert.ok(files.length, 'No main test files remain in the branch.');
  for (const name of oldTests.filter(name => !isPresent(name))) t.diagnostic(`Removed test file: ${name}`);

  // Some tests and scripts use Git to find their checkout.
  git('init', '--quiet', branch);
  // Keep main's test files and fixtures next to a snapshot of the branch.
  // Relative imports load the branch without changing the live checkout.
  for (const name of available) {
    if (name && !name.startsWith('test/')) copyPath(checkout, branch, name);
  }
  // Use the same timing fixes for both copies of these main tests.
  for (const name of ['test/agent-browser.test.mjs', 'test/browser/copy-selection.test.mjs',
    'test/browser/send-entry-points.test.mjs', 'test/execution.test.mjs', 'test/peer-input.test.mjs']) {
    copyPath(checkout, main, name);
  }
  // The branch also tests a new saved draft number. Keep main's original
  // assertions here and only make its fixture finish mounting before paste.
  const pasteTest = join(main, 'test/browser/image-paste.test.mjs');
  const paste = readFileSync(pasteTest, 'utf8');
  writeFileSync(pasteTest, paste
    .replace("import { createRoot } from 'react-dom/client';", "import { createRoot } from 'react-dom/client'; import { flushSync } from 'react-dom';")
    .replace("const root=createRoot(document.getElementById('root'));", "const root=createRoot(document.getElementById('root')); const mount=element=>flushSync(()=>root.render(element));")
    .replaceAll('=>root.render(<', '=>mount(<'));
  // Use valid pictures in the shared test fixtures so the draft restore and
  // terminal assertions still run past the kept picture rejection.
  const rewind = join(main, 'test/rewind.test.mjs');
  writeFileSync(rewind, readFileSync(rewind, 'utf8')
    .replace("Buffer.from('photo').toString('base64')", JSON.stringify(pictureData))
    .replace("Buffer.from(result.draft.attachments[0].data, 'base64').toString(), 'photo'",
      `result.draft.attachments[0].data, ${JSON.stringify(pictureData)}`));
  const nativeImages = join(main, 'test/native-claude-chat.test.mjs');
  writeFileSync(nativeImages, readFileSync(nativeImages, 'utf8')
    .replace("const data = 'iVBORw0KGgo=';", `const data = ${JSON.stringify(pictureData)};`)
    .replace("filename: 'second.jpg', mime: 'image/jpeg'", "filename: 'second.png', mime: 'image/png'"));
  for (const name of oldPaths) copyPath(main, branch, name);
  // Branch code can depend on a new fixture as part of a fake test binary.
  for (const name of available) {
    if (name.startsWith('test/') && !oldPaths.includes(name) && !name.endsWith('.test.mjs')) copyPath(checkout, branch, name);
  }
  linkDependencies(branch);
  await checkPictureRejection(t, main);

  const { systemChromium } = await import('../packages/connect/src/chromium-find.js');
  const browser = process.env.HELM_TEST_CHROMIUM || (!existsSync(chromium.executablePath()) && systemChromium()) || undefined;
  const expected = await suite(t, main, join(root, 'm'), browser, files);
  const actual = await suite(t, branch, join(root, 'b'), browser, files);

  const failures = [];
  let passing = 0;
  for (const [key, before] of expected) {
    if (before.status !== 'passed') continue;
    passing++;
    const after = actual.get(key);
    if (after?.status === 'passed') continue;
    const reason = keptFix(JSON.parse(key), after);
    if (reason) t.diagnostic(`Allowed · ${describe(key)} · ${reason}`);
    else failures.push(`${describe(key)}\n  Main: passed\n  Branch: ${after?.status ?? 'case missing'}${after?.error ? '\n' + after.error : ''}`);
  }
  const baselineFailures = [...expected].filter(([, entry]) => entry.status === 'failed');
  if (baselineFailures.length) {
    t.diagnostic('Cases that already fail on main:\n' + baselineFailures.map(([key, entry]) =>
      `${describe(key)} · ${entry.error?.split('\n')[0] ?? 'failed'}`).join('\n'));
  }
  const network = 'test/network.sh';
  if (!isPresent(network)) t.diagnostic(`Removed test file: ${network}`);
  else {
    const runNetwork = async repo => {
      const state = mkdtempSync(join(root, 'network-'));
      const output = join(state, 'output');
      const result = await run(t, 'bash', [network], repo, privateEnv(state, browser), output);
      return { ...result, tail: readFileSync(output, 'utf8').split('\n').filter(line => /(^| )FAIL( |$)/.test(line)).slice(-5) };
    };
    const before = await runNetwork(main);
    const after = await runNetwork(branch);
    if (before.code === 0 && after.code !== 0) {
      failures.push(`${network}\n  Main: passed\n  Branch: ${after.signal ?? after.code}\n${after.tail.concat(after.stderr).join('\n')}`);
    }
    t.diagnostic(`${network} · main ${before.signal ?? before.code} · branch ${after.signal ?? after.code}`);
  }
  t.diagnostic(`${passing} passed on main. ${failures.length} failed only on the branch.`);
  assert.equal(failures.length, 0, failures.join('\n\n'));
});
