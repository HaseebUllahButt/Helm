import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, release, userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const encode = text => Buffer.from(text, 'utf16le').toString('base64');
const powershell = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';

// A systemd service does not count as a Windows session. Keep one wsl.exe
// open per installed unit, including after the last Ubuntu terminal closes.
// flock makes repeated starts harmless. Removing the unit ends the session.
export function wslStartup({ distro, user, unit, remove = false }) {
  if (!distro || !user || !/^[\w.-]+$/.test(distro) || !/^[\w.-]+$/.test(user) || !/^helm-(serve|agent)\.service$/.test(unit))
    throw new Error('Check the Ubuntu name, user name and Helm service name.');
  const file = `.config/systemd/user/${unit}`;
  // No quotes: wsl.exe takes them as part of the name and finds no such Ubuntu.
  const args = `--distribution ${distro} --user ${user} --cd ~ --exec /usr/bin/flock -n ${file}.lock /bin/sh ${file}.wsl`;
  const launch = `Start-Process -FilePath "$env:WINDIR\\System32\\wsl.exe" -WindowStyle Hidden -WorkingDirectory $env:WINDIR -ArgumentList '${args}'`;
  const setup = `$ErrorActionPreference = 'Stop'
$path = Join-Path ([Environment]::GetFolderPath('Startup')) 'Helm ${distro} ${user} ${unit}.lnk'
`;
  if (remove) return setup + 'if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path }';
  return setup + `$link = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
$link.TargetPath = "$PSHOME\\powershell.exe"
$link.Arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${encode(launch)}'
$link.WorkingDirectory = $env:WINDIR
$link.WindowStyle = 7
$link.Save()
${launch}`;
}

export function wslSession(unit, node) {
  const file = `.config/systemd/user/${unit}`;
  return `set -eu
cd "$HOME"
test -f ${file}
systemctl --user start ${unit}
exec '${node.replaceAll("'", "'\\''")}' - <<'JS'
const fs = require('node:fs');
const watch = fs.watch('.config/systemd/user', check);
fs.writeFileSync('${file}.ready', fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + ':' + process.pid);
function check() {
  if (!fs.existsSync('${file}')) {
    fs.rmSync('${file}.ready', { force: true });
    watch.close();
  }
}
check();
JS
`;
}

export async function configureWsl(unit, remove = false) {
  if (process.platform !== 'linux' || !/microsoft/i.test(release()) || process.env.HELM_NO_SERVICE === '1') return;
  const file = join(homedir(), '.config/systemd/user', unit);
  if (!remove && !existsSync(file)) throw new Error('Install the Helm service first.');
  if (remove && !existsSync(file + '.wsl')) return;
  const distro = process.env.WSL_DISTRO_NAME || (await exec('wslpath', ['-w', '/'])).stdout.trim().split('\\')[3];
  const script = wslStartup({ distro, user: userInfo().username, unit, remove });
  // A command from the phone runs under systemd, outside the terminal that
  // supplied WSL_INTEROP. Use WSL's active Windows bridge in that case.
  const env = { ...process.env };
  if (!existsSync(env.WSL_INTEROP ?? '')) {
    const socket = readdirSync('/run/WSL').filter(s => /^\d+_interop$/.test(s)).sort((a, b) => parseInt(b) - parseInt(a))[0];
    if (socket) env.WSL_INTEROP = '/run/WSL/' + socket;
  }
  if (!remove) writeFileSync(file + '.wsl', wslSession(unit, process.execPath), { mode: 0o600 });
  await exec(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encode(script)], { env, timeout: 15000 });
  if (remove) {
    rmSync(file + '.wsl', { force: true });
    rmSync(file + '.lock', { force: true });
    return;
  }
  // Start-Process reports creation of wsl.exe, not the Linux session.
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const until = Date.now() + 10000;
  do {
    try {
      const [id, pid] = readFileSync(file + '.ready', 'utf8').split(':');
      if (boot === id && /^\d+$/.test(pid) && existsSync('/proc/' + pid)) return;
    } catch { /* still starting */ }
    await delay(100);
  } while (Date.now() < until);
  throw new Error('Windows did not keep Ubuntu open.');
}
