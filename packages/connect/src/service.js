import { writeFileSync, mkdirSync, rmSync, existsSync, readFileSync, renameSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { join, dirname, delimiter } from 'node:path';
import { platform, setPriority, userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { HOME } from './paths.js';
import { ensureFastTcp, ensureTcpRecovery } from './network-recovery.js';
import { configureWsl } from './wsl-service.js';
import { OWN_NAME } from './own-node.js';

const exec = promisify(execFile);
async function windowsStartup(unit, remove = false) {
  try { await configureWsl(unit, remove); }
  catch (err) {
    console.warn('Helm could not ' + (remove ? 'remove' : 'set up') + ' Windows sign-in. ' +
      'Keep Ubuntu open. Check Windows access in Ubuntu. ' + (err.code || ''));
  }
}
const AGENT_UNIT = 'helm-agent.service';
const SERVE_UNIT = 'helm-serve.service';
const unitDir = join(HOME, '.config/systemd/user');
const binPath = fileURLToPath(new URL('../bin/helm.js', import.meta.url));
const LAUNCH_LABEL = 'dev.helm.serve';
const launchFile = join(HOME, 'Library/LaunchAgents', `${LAUNCH_LABEL}.plist`);
// npm and agent launchers must find the same Node as the service, even
// when both Intel and Apple silicon Homebrew installations exist.
const macPath = () => [...new Set([join(HOME, '.local/bin'), dirname(process.execPath),
  ...(process.env.PATH || '').split(':'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean))].join(':');
const launchDomain = () => `gui/${userInfo().uid}`;
const xml = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');

/** Quote one systemd ExecStart/Environment value without involving a shell. */
export function systemdArg(value) {
  const text = String(value);
  if (/[\0\r\n]/.test(text)) throw new Error('service arguments cannot contain newlines');
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;
}

/**
 * The unit's start line. `@` makes the next word the program's own name, so
 * Node starts as `helm`, not as `node` (own-node.js says why).
 */
export const execStart = (node, args) =>
  `ExecStart=@${systemdArg(node)} ${[OWN_NAME, ...args].map(systemdArg).join(' ')}`;

/**
 * A unit written before Helm started Node under its own name still starts
 * `node`. Only the program part of its start line changes: the arguments
 * are the owner's. Returns the new text, or null when nothing changes.
 */
export function renamedUnit(text) {
  const next = text.replace(/^ExecStart=("(?:[^"\\]|\\.)*") /m, (_, node) => `ExecStart=@${node} ${systemdArg(OWN_NAME)} `);
  return next === text ? null : next;
}

const QUOTED = '"(?:[^"\\\\]|\\\\.)*"';
/** A start line as Helm writes it: Node, Helm's name, helm.js, then the owner's options. */
const START_LINE = new RegExp(`^ExecStart=(?:@(${QUOTED}) "${OWN_NAME}"|(${QUOTED})) (${QUOTED}) (?="up"(?: |$))(.*)$`, 'm');
const plainWord = (quoted) => quoted.slice(1, -1).replace(/\\(.)/g, '$1').replaceAll('%%', '%');

/** The options after `up` in a unit, or null for a start line Helm did not write. */
export function unitOptions(text) {
  const line = START_LINE.exec(text);
  return line ? line[4].match(new RegExp(QUOTED, 'g')).slice(1).map(plainWord) : null;
}

/**
 * A unit names Node by its full path, and nvm, fnm and others move it. Only
 * the program and Node's folder in PATH change: the options and the other
 * lines are the owner's. A helm.js that is still there stays too, so a
 * `helm start` from another checkout does not take over the service. Returns the new text, or null when nothing changes.
 */
export function refreshedUnit(text, { node = process.execPath, bin = binPath } = {}) {
  const line = START_LINE.exec(text);
  if (!line) return null;
  const old = plainWord(line[1] ?? line[2]);
  const program = existsSync(plainWord(line[3])) ? plainWord(line[3]) : bin;
  if (old === node && program === plainWord(line[3])) return null;
  let next = text.replace(START_LINE, () => `${execStart(node, [program])} ${line[4]}`);
  if (dirname(old) !== dirname(node)) {
    next = next.replace(new RegExp(`^Environment=(${QUOTED})$`, 'gm'), (whole, quoted) => {
      const value = plainWord(quoted);
      if (!value.startsWith('PATH=')) return whole;
      const dirs = value.slice(5).split(delimiter).map((dir) => dir === dirname(old) ? dirname(node) : dir);
      if (!dirs.includes(dirname(node))) dirs.push(dirname(node));
      return `Environment=${systemdArg(`PATH=${[...new Set(dirs)].join(delimiter)}`)}`;
    });
  }
  return next;
}

/**
 * Give an installed service the new start line, and start it again so it
 * takes effect now. Only the unit that runs this process, and only once:
 * the rewritten line no longer matches. systemd must read the new line as
 * the same program under Helm's name, or the old file comes back: a unit
 * that cannot start leaves a machine nobody can reach. True when a restart
 * is on its way.
 */
export async function renameService({ dir = unitDir, run = exec, units = [SERVE_UNIT, AGENT_UNIT] } = {}) {
  if (platform() !== 'linux' || process.env.HELM_NO_SERVICE === '1' || !process.env.INVOCATION_ID) return false;
  const show = (unit, what) => run('systemctl', ['--user', 'show', unit, '-p', what, '--value']).then(({ stdout }) => stdout.trim());
  const program = (line) => /\bpath=(.*?) ; argv\[\]=/.exec(line)?.[1] ?? null;
  for (const unit of units) {
    const file = join(dir, unit);
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    const next = renamedUnit(text);
    if (!next) continue;
    // A `helm up` run by hand must not restart the service under it.
    if (Number(await show(unit, 'MainPID').catch(() => '')) !== process.pid) continue;
    const loaded = await show(unit, 'ExecStart');
    // An extra file (a drop-in) can hold the start line. Then this file does
    // not count: a change here has no effect, and its undo costs seconds.
    const own = START_LINE.exec(text);
    if (own && !loaded.includes(plainWord(own[3]))) continue;
    const before = program(loaded);
    const write = (body) => { writeFileSync(`${file}.tmp`, body); renameSync(`${file}.tmp`, file); };
    write(next);
    await run('systemctl', ['--user', 'daemon-reload']);
    const after = await show(unit, 'ExecStart').catch(() => '');
    if (!before || program(after) !== before || !after.includes(`argv[]=${OWN_NAME} `)) {
      write(text);
      await run('systemctl', ['--user', 'daemon-reload']);
      throw new Error(`systemd did not accept the new start line in ${unit}; the old one is back`);
    }
    await run('systemctl', ['--user', '--no-block', 'restart', unit]);
    return true;
  }
  return false;
}

/**
 * Each agent runs in its own systemd group, and Linux divides a busy
 * processor evenly between groups. With twenty agents that build and test,
 * Helm waited longer for its turn than it ran, and every agent waits for
 * Helm. A larger share lets Helm go first; it takes nothing from the agents
 * while Helm is idle. A share that the owner set stays. It lasts until the
 * computer restarts, and Helm asks again at each start.
 *
 * Some schedulers (scx_lavd on the owner's `why`) ignore shares and follow
 * only a process's own priority. Where the owner's account may raise that,
 * Helm does so for its main thread alone: with reset-on-fork, agents and
 * other programs it starts keep the normal priority.
 */
export async function raiseShare({ run = exec, units = [SERVE_UNIT, AGENT_UNIT] } = {}) {
  if (platform() !== 'linux' || process.env.HELM_NO_SERVICE === '1' || !process.env.INVOCATION_ID) return;
  for (const unit of units) {
    const { stdout } = await run('systemctl', ['--user', 'show', unit, '-p', 'MainPID,CPUWeight']);
    if (!stdout.split('\n').includes(`MainPID=${process.pid}`)) continue;
    if (!/^CPUWeight=\d+$/m.test(stdout)) {
      await run('systemctl', ['--user', 'set-property', '--runtime', unit, 'CPUWeight=1000']);
    }
    await run('chrt', ['--reset-on-fork', '--other', '--pid', '0', String(process.pid)]);
    try { setPriority(process.pid, -10); } catch { /* This account may not. */ }
    return;
  }
}

/**
 * Install helm as a user service so the machine reconnects on its own after a
 * reboot. A user unit rather than a system one: it runs as you, with your
 * agents' credentials, and needs no root.
 */
/**
 * @param {object} [opts]
 * @param {'agent'|'serve'} [opts.mode]  'agent' joins a relay; 'serve' hosts one here
 * @param {string[]} [opts.args]         extra arguments for the serve unit
 */
export async function installService({ mode = 'agent', args = [] } = {}) {
  const UNIT = mode === 'serve' ? SERVE_UNIT : AGENT_UNIT;
  // Both modes do the same thing now: every machine runs a hub and a daemon,
  // because any machine has to be able to answer a phone on its own.
  const command = ['up', ...args];

  if (process.env.HELM_NO_SERVICE === '1') {
    console.log('(skipping service install: HELM_NO_SERVICE=1)');
    return { installed: false };
  }
  const recovery = await ensureTcpRecovery();
  if (recovery.repair) console.warn(`  packet-size recovery needs setup: run ${recovery.repair}`);
  const fast = await ensureFastTcp();
  if (fast.repair) console.warn(`  fast sending on lossy links needs setup: run ${fast.repair}`);
  if (platform() === 'darwin') {
    const searchPath = macPath();
    const logs = join(HOME, 'Library/Logs/helm');
    mkdirSync(logs, { recursive: true });
    mkdirSync(join(HOME, 'Library/LaunchAgents'), { recursive: true });
    writeFileSync(launchFile, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LAUNCH_LABEL}</string>
<key>ProgramArguments</key><array>${[process.execPath, binPath, ...command].map((v) => `<string>${xml(v)}</string>`).join('')}</array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(searchPath)}</string><key>NODE_ENV</key><string>production</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${xml(join(logs, 'serve.log'))}</string>
<key>StandardErrorPath</key><string>${xml(join(logs, 'serve.log'))}</string>
</dict></plist>\n`);
    return loadMacService();
  }
  if (platform() !== 'linux') {
    console.log(
      `\nautomatic service install supports Linux and macOS. Run this to keep helm up:\n` +
      `  ${process.execPath} ${binPath} run\n`
    );
    return { installed: false };
  }

  mkdirSync(unitDir, { recursive: true });

  // systemd hands a unit a minimal PATH, which will not include the places a
  // single-binary tool installs itself. Include the paths used by agent programs.
  const searchPath = [
    join(HOME, '.local/bin'), join(HOME, 'bin'),
    '/usr/local/bin', '/usr/bin', '/bin',
    ...(process.env.PATH ?? '').split(delimiter),
  ].filter((p, i, a) => p && a.indexOf(p) === i).join(':');

  writeFileSync(
    join(unitDir, UNIT),
    `[Unit]
Description=helm ${mode}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
${execStart(process.execPath, [binPath, ...command])}
# Session hosts normally run in their own transient unit. Keep a detached
# fallback host alive across a daemon restart too; the host owns the long-lived
# terminal and agent processes that the daemon reconnects to afterward.
KillMode=process
Restart=always
RestartSec=3
Environment=NODE_ENV=production
Environment=${systemdArg(`PATH=${searchPath}`)}

[Install]
WantedBy=default.target
`
  );

  // No GitHub timer: machines keep each other on the owner's own newest
  // saved version (agent.js), and GitHub is a button in Settings.
  await (await import('./update.js')).removeUpdateTimer().catch(() => {});

  await exec('systemctl', ['--user', 'daemon-reload']);
  // `enable --now` does not restart a unit that is already active, so a
  // re-install with different arguments (say, a new --advertise address after
  // the VM's IP changed) would leave the old process running with the old
  // ones. Restart starts an inactive unit and replaces an active one alike.
  await exec('systemctl', ['--user', 'enable', UNIT]);
  await exec('systemctl', ['--user', 'restart', UNIT]);

  // Without lingering the unit stops when the last login session ends, which
  // is exactly wrong for a machine you want to reach while logged out.
  let lingering = true;
  await exec('loginctl', ['enable-linger']).catch(() => { lingering = false; });
  if (!lingering) {
    console.warn(
      `  warning: this service may stop when you log out. Fix it with:\n` +
      `    sudo loginctl enable-linger ${userInfo().username}`
    );
  }
  await windowsStartup(UNIT);
  return { installed: true, unit: UNIT, lingering };
}

export async function uninstallService({ mode = 'agent' } = {}) {
  const UNIT = mode === 'serve' ? SERVE_UNIT : AGENT_UNIT;
  if (process.env.HELM_NO_SERVICE === '1') return { removed: false };
  if (platform() === 'darwin') {
    await exec('launchctl', ['bootout', `${launchDomain()}/${LAUNCH_LABEL}`]).catch(() => {});
    const removed = existsSync(launchFile);
    rmSync(launchFile, { force: true });
    return { removed };
  }
  if (platform() !== 'linux') return { removed: false };
  await exec('systemctl', ['--user', 'disable', '--now', UNIT]).catch(() => {});
  await (await import('./update.js')).removeUpdateTimer().catch(() => {});
  const file = join(unitDir, UNIT);
  if (existsSync(file)) rmSync(file);
  await windowsStartup(UNIT, true);
  await exec('systemctl', ['--user', 'daemon-reload']).catch(() => {});
  return { removed: true };
}

/** Pause running Helm units before changing this machine's network. */
export async function pauseServices() {
  if (process.env.HELM_NO_SERVICE === '1') return [];
  if (platform() === 'darwin') {
    const active = await exec('launchctl', ['print', `${launchDomain()}/${LAUNCH_LABEL}`]).then(() => true, () => false);
    if (!active) return [];
    await exec('launchctl', ['bootout', `${launchDomain()}/${LAUNCH_LABEL}`]);
    return [LAUNCH_LABEL];
  }
  if (platform() !== 'linux') return [];
  const active = [];
  try {
    for (const unit of [SERVE_UNIT, AGENT_UNIT]) {
      const running = await exec('systemctl', ['--user', 'is-active', unit])
        .then(({ stdout }) => stdout.trim() === 'active', () => false);
      if (running) {
        await exec('systemctl', ['--user', 'stop', unit]);
        active.push(unit);
      }
    }
  } catch (err) {
    await resumeServices(active);
    throw err;
  }
  return active;
}

export async function resumeServices(units) {
  if (platform() === 'darwin') {
    if (units.length) await bootstrapMacService();
    return;
  }
  for (const unit of units) await exec('systemctl', ['--user', 'start', unit]);
}

// bootout returns before launchd releases the old service label. During
// that interval bootstrap reports EIO (5), even for a valid login service.
async function bootstrapMacService() {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try { return await exec('launchctl', ['bootstrap', launchDomain(), launchFile]); }
    catch (error) {
      if (error.code !== 5 || Date.now() >= deadline) throw error;
      await delay(250);
    }
  }
}

async function loadMacService() {
  await exec('launchctl', ['bootout', `${launchDomain()}/${LAUNCH_LABEL}`]).catch(() => {});
  await bootstrapMacService();
  return { installed: true, unit: LAUNCH_LABEL };
}

/** The options the installed service starts `helm up` with; none when it has no service file Helm wrote. */
async function savedOptions() {
  if (platform() === 'darwin') {
    if (!existsSync(launchFile)) return [];
    const { stdout } = await exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', launchFile]);
    const { ProgramArguments: saved } = JSON.parse(stdout);
    return Array.isArray(saved) && saved[2] === 'up' ? saved.slice(3) : [];
  }
  const file = [SERVE_UNIT, AGENT_UNIT].map((unit) => join(unitDir, unit)).find((path) => existsSync(path));
  return (file && unitOptions(readFileSync(file, 'utf8'))) || [];
}

/**
 * Start options for a machine that becomes the home at `home`, or a pc again
 * (`home` null). Only that address and the listen address change: the port,
 * name, tunnel and other addresses are the owner's.
 */
export function homeOptions(options, home) {
  const kept = [];
  for (let i = 0; i < options.length; i++) {
    const flag = options[i];
    if (flag !== '--advertise' && flag !== '--host') { kept.push(flag); continue; }
    const value = options[i + 1]?.startsWith('--') === false ? options[++i] : null;
    if (flag === '--host' || !value || value.replace(/\/$/, '') === home) continue;
    // An https address is what made this machine the home.
    if (home || !value.startsWith('https://')) kept.push(flag, value);
  }
  return [...(home ? ['--advertise', home] : []), ...kept, '--host', home ? '127.0.0.1' : '0.0.0.0'];
}

/** Install the service again for a new home address, with its other options kept. */
export async function installForHome(home) {
  return installService({ mode: 'serve', args: homeOptions(await savedOptions(), home) });
}

/** Reinstalling preserves an existing home's listen/advertise arguments. */
export async function startService({ port = 8787 } = {}) {
  if (platform() === 'darwin' && process.env.HELM_NO_SERVICE !== '1' && existsSync(launchFile)) {
    // Homebrew moves Node when it upgrades. Refresh only the executable
    // paths and keep the owner's arguments and other login settings.
    const plist = (...args) => exec('/usr/bin/plutil', args);
    const { stdout } = await plist('-convert', 'json', '-o', '-', launchFile);
    const { ProgramArguments: saved, EnvironmentVariables: env } = JSON.parse(stdout);
    if (!Array.isArray(saved) || saved[2] !== 'up') throw new Error(`Check the Helm login service in ${launchFile}.`);
    const path = macPath();
    if (saved[0] !== process.execPath || saved[1] !== binPath || env?.PATH !== path) {
      const temp = `${launchFile}.${process.pid}.tmp`;
      writeFileSync(temp, readFileSync(launchFile), { flag: 'wx', mode: 0o600 });
      try {
        const args = [process.execPath, binPath, ...saved.slice(2)];
        await plist('-replace', 'ProgramArguments', '-json', JSON.stringify(args), temp);
        await plist('-replace', 'EnvironmentVariables.PATH', '-string', path, temp);
        renameSync(temp, launchFile);
      } finally { rmSync(temp, { force: true }); }
    }
    return loadMacService();
  }
  if (platform() === 'linux' && process.env.HELM_NO_SERVICE !== '1') {
    for (const unit of [SERVE_UNIT, AGENT_UNIT]) {
      const file = join(unitDir, unit);
      if (existsSync(file)) {
        const next = refreshedUnit(readFileSync(file, 'utf8'));
        if (next) {
          writeFileSync(`${file}.tmp`, next);
          renameSync(`${file}.tmp`, file);
        }
        await exec('systemctl', ['--user', 'daemon-reload']);
        await exec('systemctl', ['--user', 'enable', unit]);
        await exec('systemctl', ['--user', 'restart', unit]);
        await windowsStartup(unit);
        return { installed: true, unit };
      }
    }
  }
  return installService({ mode: 'serve', args: ['--port', String(port)] });
}
