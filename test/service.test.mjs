import test from 'node:test';
import assert from 'node:assert/strict';
import { systemdArg } from '../packages/connect/src/service.js';

test('systemd service arguments preserve spaces and disable specifiers', () => {
  assert.equal(systemdArg('/home/a path/helm'), '"/home/a path/helm"');
  assert.equal(systemdArg('https://helm.example/%n'), '"https://helm.example/%%n"');
  assert.equal(systemdArg('a"b\\c'), '"a\\"b\\\\c"');
  assert.throws(() => systemdArg('one\ntwo'), /newlines/);
});

test('the service starts Node under Helm\'s own name', async () => {
  const { execStart, renamedUnit } = await import('../packages/connect/src/service.js');
  assert.equal(execStart('/usr/bin/node', ['/a b/helm.js', 'up', '--name', '50%']),
    'ExecStart=@"/usr/bin/node" "helm" "/a b/helm.js" "up" "--name" "50%%"');
  const old = '[Service]\nType=simple\nExecStart="/usr/bin/node" "/x/helm.js" "up" "--host" "0.0.0.0"\nRestart=always\n';
  const next = renamedUnit(old);
  assert.equal(next, '[Service]\nType=simple\nExecStart=@"/usr/bin/node" "helm" "/x/helm.js" "up" "--host" "0.0.0.0"\nRestart=always\n');
  // Once only, and never a line Helm did not write this way.
  assert.equal(renamedUnit(next), null);
  assert.equal(renamedUnit('ExecStart=/usr/bin/node /x/helm.js up\n'), null);
});

test('a service file follows Node when it moves and keeps the owner\'s lines', async () => {
  const { refreshedUnit, unitOptions } = await import('../packages/connect/src/service.js');
  const unit = (start, path) => `[Service]\n${start} "up" "--port" "9000" "--name" "50%% \\"a\\""\nNice=5\nEnvironment=NODE_ENV=production\nEnvironment="PATH=${path}"\nEnvironment="KEY=a b"\n`;
  const moved = { node: '/nvm/v26/bin/node', bin: '/new/helm.js' };
  const next = unit('ExecStart=@"/nvm/v26/bin/node" "helm" "/new/helm.js"', '/me/bin:/nvm/v26/bin:/usr/bin');
  assert.equal(refreshedUnit(unit('ExecStart=@"/nvm/v24/bin/node" "helm" "/gone/helm.js"', '/me/bin:/nvm/v24/bin:/usr/bin'), moved), next);
  assert.equal(refreshedUnit(unit('ExecStart="/nvm/v24/bin/node" "/gone/helm.js"', '/me/bin:/nvm/v24/bin:/usr/bin'), moved), next);
  assert.equal(refreshedUnit(next, moved), null);
  assert.equal(refreshedUnit('ExecStart=/usr/bin/node /x/helm.js up\n', moved), null);
  assert.deepEqual(unitOptions(next), ['--port', '9000', '--name', '50% "a"']);
  // Another checkout's helm.js does not take the place of one that is there.
  const here = process.argv[1];
  assert.match(refreshedUnit(unit(`ExecStart=@"/old/node" "helm" "${here}"`, '/usr/bin'), moved), new RegExp(`"helm" "${here}" "up"`));
});

test('an installed service file is renamed once, and comes back if systemd refuses it', { skip: process.platform !== 'linux' }, async () => {
  const { mkdtempSync, readFileSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { renameService } = await import('../packages/connect/src/service.js');
  const dir = mkdtempSync(join(tmpdir(), 'helm-unit-'));
  const file = join(dir, 'helm-serve.service');
  const old = '[Service]\nExecStart="/usr/bin/node" "/x/helm.js" "up"\n';
  const kept = { ...process.env };
  process.env.INVOCATION_ID = 'test';
  delete process.env.HELM_NO_SERVICE;
  // systemd as it answers: the line it has loaded, and the service's process.
  const systemd = ({ pid = process.pid, accepts = true } = {}) => {
    const calls = [];
    let loaded = old;
    const run = async (_cmd, args) => {
      calls.push(args.filter((a) => a !== '--user').join(' '));
      if (args.includes('daemon-reload')) loaded = readFileSync(file, 'utf8');
      if (args.includes('MainPID')) return { stdout: `${pid}\n` };
      if (args.includes('ExecStart')) {
        const named = loaded.includes('ExecStart=@');
        return { stdout: `{ path=/usr/bin/node ; argv[]=${named && accepts ? 'helm' : '/usr/bin/node'} /x/helm.js up ; ignore_errors=no }\n` };
      }
      return { stdout: '' };
    };
    return { run, calls };
  };
  try {
    writeFileSync(file, old);
    const ok = systemd();
    assert.equal(await renameService({ dir, run: ok.run }), true);
    assert.match(readFileSync(file, 'utf8'), /^ExecStart=@"\/usr\/bin\/node" "helm" "\/x\/helm\.js" "up"$/m);
    assert.equal(ok.calls.at(-1), '--no-block restart helm-serve.service');
    // Started again under the new line: nothing more to do, so no restart loop.
    const again = systemd();
    assert.equal(await renameService({ dir, run: again.run }), false);
    assert.deepEqual(again.calls, []);

    // An extra file holds the start line, so a change here cannot work.
    const elsewhere = old.replace('/x/helm.js', '/not-loaded/helm.js');
    writeFileSync(file, elsewhere);
    const extra = systemd();
    assert.equal(await renameService({ dir, run: extra.run }), false);
    assert.equal(readFileSync(file, 'utf8'), elsewhere);
    assert.ok(!extra.calls.includes('daemon-reload'));

    // A `helm up` run by hand is not the service's process.
    writeFileSync(file, old);
    const other = systemd({ pid: 1 });
    assert.equal(await renameService({ dir, run: other.run }), false);
    assert.equal(readFileSync(file, 'utf8'), old);

    // systemd reads the line another way: the old file is back, no restart.
    const refuses = systemd({ accepts: false });
    await assert.rejects(renameService({ dir, run: refuses.run }), /old one is back/);
    assert.equal(readFileSync(file, 'utf8'), old);
    assert.ok(!refuses.calls.some((c) => c.includes('restart')));
  } finally {
    process.env = kept;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows keeps one Ubuntu session until the Helm service is removed', { skip: process.platform !== 'linux', timeout: 5000 }, async t => {
  const { wslStartup, wslSession } = await import('../packages/connect/src/wsl-service.js');
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, watch } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawn, spawnSync } = await import('node:child_process');
  const { once } = await import('node:events');
  const unit = 'helm-serve.service';
  const opts = { distro: 'Ubuntu-24.04', user: 'guest', unit };
  const script = wslStartup(opts);
  const command = Buffer.from(script.match(/-EncodedCommand (\S+)'/)[1], 'base64').toString('utf16le');
  assert.ok(script.endsWith(command));
  assert.match(command, /--distribution Ubuntu-24\.04 --user guest /);
  assert.throws(() => wslStartup({ ...opts, distro: "Ubuntu'; exit" }));
  assert.doesNotMatch(wslStartup({ ...opts, remove: true }), /Start-Process/);
  const home = mkdtempSync(join(tmpdir(), 'helm-wsl-'));
  const dir = join(home, '.config/systemd/user');
  const file = join(dir, unit);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, '');
  writeFileSync(file + '.wsl', wslSession(unit, process.execPath));
  writeFileSync(join(home, 'systemctl'), '#!/bin/sh\ntest "$*" = "--user start helm-serve.service"\n', { mode: 0o700 });
  const options = { cwd: home, env: { HOME: home, PATH: home + ':/usr/bin:/bin' } };
  const args = command.split("--exec ")[1].slice(0, -1).split(' ');
  const watcher = watch(dir);
  const child = spawn(args[0], args.slice(1), options);
  t.after(() => {
    watcher.close();
    rmSync(home, { recursive: true, force: true });
  });
  const exited = once(child, 'exit');
  while (!existsSync(file + '.ready')) await Promise.race([once(watcher, 'change'), exited.then(() => assert.fail('Ubuntu exited early'))]);
  assert.equal(spawnSync(args[0], args.slice(1), options).status, 1);
  rmSync(file);
  assert.deepEqual(await exited, [0, null]);
  assert.equal(existsSync(file + '.ready'), false);
});
