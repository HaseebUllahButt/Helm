import { existsSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, readdirSync, readlinkSync, rmSync, accessSync, constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { homedir, platform } from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HELM_DIR } from './paths.js';

/**
 * helm as a desktop application: its own window, its own icon, opening the
 * helm running on this machine.
 *
 * Installing the PWA from the browser looks like the same thing and is not.
 * A phone installs it from the VM's public address, which is right there -
 * but a computer that runs a daemon of its own then has an app whose scope is
 * the VM's origin, so opening it lands on a pairing screen and going where it
 * should means leaving that scope, which the browser marks with a grey origin
 * bar across the top. An app window pointed at this machine's own address has
 * none of that: it signs itself in with the local key and there is nothing to
 * click.
 */

/**
 * NOT `helm`. Icon lookup goes through the user's theme before it falls back
 * to hicolor, and Papirus - which a lot of people run - ships an unrelated
 * `helm.svg`. Name the icon `helm` and their launcher shows that instead, at
 * every size, however many copies of ours are installed. This name is nobody
 * else's.
 */
const ICON = 'helm-app';
const ENTRY = 'helm-app.desktop';

/** Chromium-family browsers take `--app=`; that is what gives a bare window. */
const BROWSERS = [
  'chromium', 'chromium-browser', 'google-chrome-stable', 'google-chrome',
  'brave-browser', 'brave', 'microsoft-edge-stable', 'vivaldi-stable',
];

const dataHome = () => process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
const appsDir = () => join(dataHome(), 'applications');
const iconDir = (size) => join(dataHome(), 'icons', 'hicolor', size, 'apps');
const assets = () => fileURLToPath(new URL('../../../apps/web/public/', import.meta.url));

/** Walk PATH ourselves rather than asking a shell, which would have to quote. */
const which = (bin) => {
  if (!bin) return null;
  if (bin.includes('/')) return existsSync(bin) ? bin : null;
  for (const dir of (process.env.PATH || '').split(':')) {
    if (!dir) continue;
    const full = join(dir, bin);
    try { accessSync(full, constants.X_OK); return full; } catch { /* keep looking */ }
  }
  return null;
};

const run = (bin, args) => {
  try { execFileSync(bin, args, { stdio: 'ignore' }); return true; } catch { return false; }
};

/** The sizes we can install with no tools at all, straight from the repo. */
const SHIPPED = [['192x192', 'icon-192.png'], ['512x512', 'icon-512.png']];
/** And the ones worth generating when the machine has ImageMagick. */
const RESIZED = [16, 24, 32, 48, 64, 128, 256];

function installIcons() {
  const from = assets();
  const written = [];
  for (const [size, file] of SHIPPED) {
    const src = join(from, file);
    if (!existsSync(src)) continue;
    mkdirSync(iconDir(size), { recursive: true });
    const dest = join(iconDir(size), `${ICON}.png`);
    copyFileSync(src, dest);
    written.push(dest);
  }
  const svg = join(from, 'icon.svg');
  if (existsSync(svg)) {
    mkdirSync(iconDir('scalable'), { recursive: true });
    const dest = join(iconDir('scalable'), `${ICON}.svg`);
    copyFileSync(svg, dest);
    written.push(dest);
  }
  // A 512px source scaled down by the launcher is soft at 32px. Fix it where
  // there is something to fix it with, and do without where there is not.
  const magick = which('magick') || which('convert');
  const big = join(from, 'icon-512.png');
  if (magick && existsSync(big)) {
    for (const px of RESIZED) {
      const dir = iconDir(`${px}x${px}`);
      mkdirSync(dir, { recursive: true });
      const dest = join(dir, `${ICON}.png`);
      if (run(magick, [big, '-resize', `${px}x${px}`, dest])) written.push(dest);
    }
  }
  return written;
}

/**
 * The window is a plain `--app=` window in a browser profile of its own, set
 * to the system title bar. It then looks native everywhere: a desktop that
 * draws title bars (GNOME, KDE, macOS, Windows) gives it its own bar and
 * Close button, and a tiling desktop that draws none (niri with
 * prefer-no-csd, Hyprland, sway) leaves it bare, and Helm's page draws its own
 * Close button. Chromium's own frame never shows: no zoom, extensions or menu
 * buttons. An installed web app always keeps those, so Helm never installs
 * one. The setting is per browser profile, so the window needs its own; the
 * owner's everyday one is left alone. Helm signs this window in with the
 * machine's local key, so the separate profile costs nothing to sign into.
 * The window loads no add-ons: a browser launcher reads the owner's flags
 * file, and Helm's own add-on there must connect from the owner's browser
 * only (browser-extension.js).
 */
const windowProfile = () => join(HELM_DIR, 'app-window');

const prefsFile = (dir) => join(dir, 'Default', 'Preferences');
const readPrefs = (dir) => { try { return JSON.parse(readFileSync(prefsFile(dir), 'utf8')); } catch { return null; } };

/**
 * Set the system title bar. Returns true when it changed. An open window
 * would write its own setting back over it as it closes.
 */
function seedWindowProfile(dir) {
  if (profileInUse(dir)) return false;
  const prefs = readPrefs(dir) ?? {};
  if (prefs?.browser?.custom_chrome_frame === false) return false;
  mkdirSync(join(dir, 'Default'), { recursive: true });
  writeFileSync(prefsFile(dir), JSON.stringify({ ...prefs, browser: { ...prefs.browser, custom_chrome_frame: false } }));
  return true;
}

/** The browser that holds the window profile's lock: its process id, 0 when unknown, or null. */
function lockHolder(dir) {
  let target;
  try { target = readlinkSync(join(dir, 'SingletonLock')); } catch { return null; }
  return Number(target.split('-').pop()) || 0;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

/** A browser still running on the window profile holds its lock; a second one would only hand over. */
function profileInUse(dir) {
  const pid = lockHolder(dir);
  return pid === 0 || (pid !== null && alive(pid));
}

/**
 * Earlier Helm set Chromium's own frame. Chromium writes its settings back as
 * it exits, after it lets go of the lock, so while the Helm window is open
 * the change waits for that browser to end. It shows the next time the
 * window opens. `onChange` hears when it is made.
 */
export function syncWindowFrame({ onChange = () => {}, everyMs = 500 } = {}) {
  const dir = windowProfile();
  if (platform() !== 'linux' || !readPrefs(dir)) return { waiting: false };
  if (!profileInUse(dir)) {
    if (seedWindowProfile(dir)) onChange();
    return { waiting: false };
  }
  if (readPrefs(dir)?.browser?.custom_chrome_frame === false) return { waiting: false };
  let pid = lockHolder(dir);
  const timer = setInterval(() => {
    if (pid && alive(pid)) return;
    // Opened again in the meantime: wait for that browser instead.
    if (profileInUse(dir)) { pid = lockHolder(dir); return; }
    clearInterval(timer);
    if (seedWindowProfile(dir)) onChange();
  }, everyMs);
  timer.unref();
  return { waiting: true, stop: () => clearInterval(timer) };
}

/**
 * The window class a chromium app window reports, so the launcher can match
 * the window to this entry and show its icon rather than a generic one.
 * Best-effort: it is only ever cosmetic, and getting it wrong costs an icon
 * in the task switcher, not a working app.
 */
const wmClass = (url, profile) => `chrome-${new URL(url).hostname}__-${profile}`;

/**
 * Write the launcher. Returns what it did, so the caller can say it.
 * @param {{ url: string, browser?: string, profile?: string }} opts
 */
/**
 * Remote screens open in a browser profile of their own, so these settings
 * never reach the Helm app window or the owner's browser. Only screen links
 * (screen.js SCREEN_URL) open there. Each setting is for pages on this
 * computer's 127.0.0.1, where the screen's forward listens:
 * - automatic_fullscreen: the screen fills the display with no click first.
 * - keyboard_lock: the page may take Super keys and the browser's own keys.
 * - brave_webcompat_keyboard: Brave hides the keyboard lock behind its
 *   Shields; this lets these pages use it (tested with Brave 1.99).
 */
const screenProfile = () => join(HELM_DIR, 'screen-window');
export const SCREEN_SITE = 'http://127.0.0.1:*,*';
const SCREEN_SETTINGS = ['automatic_fullscreen', 'keyboard_lock', 'brave_webcompat_keyboard'];

export function closeNiriWindow() {
  const window = JSON.parse(execFileSync('niri', ['msg', '--json', 'focused-window'], { encoding: 'utf8' }));
  if (!Number.isSafeInteger(window?.id) || window.id <= 0 || !Number.isSafeInteger(window.pid) || window.pid <= 0) return;
  let args;
  try { args = readFileSync(`/proc/${window.pid}/cmdline`, 'utf8').split('\0'); }
  catch { return; }
  const [title] = args;
  const flag = `--user-data-dir=${screenProfile()}`;
  // Brave can replace argv with a single process title that lists its flags.
  if (!title || args.includes(flag) || ` ${title} `.includes(` ${flag} `)) return;
  // Focus can change while we read the process. Close only the window we checked.
  execFileSync('niri', ['msg', 'action', 'close-window', '--id', String(window.id)], { stdio: 'ignore' });
}

/** Write the screen profile's settings while no browser holds it. True when written. */
export function seedScreenProfile(dir = screenProfile()) {
  if (profileInUse(dir)) return false;
  const prefs = readPrefs(dir) ?? {};
  const exceptions = { ...prefs.profile?.content_settings?.exceptions };
  for (const name of SCREEN_SETTINGS) exceptions[name] = { ...exceptions[name], [SCREEN_SITE]: { setting: 1 } };
  mkdirSync(join(dir, 'Default'), { recursive: true });
  writeFileSync(prefsFile(dir), JSON.stringify({
    ...prefs,
    browser: { ...prefs.browser, custom_chrome_frame: false },
    profile: { ...prefs.profile, content_settings: { ...prefs.profile?.content_settings, exceptions } },
  }));
  return true;
}

/**
 * Open a remote screen in a window of its own: no tabs, no address bar.
 * The screen profile is one browser, so a second --app opens one more
 * window in the browser that runs (its settings are already in).
 * `env` carries the desktop's display: a user service may start without it.
 */
export function openAppWindow(url, { env = process.env } = {}) {
  if (platform() !== 'linux') return false;
  let bin = null;
  try {
    const exec = /^Exec=(.*)$/m.exec(readFileSync(join(appsDir(), 'helm-app.desktop'), 'utf8'))?.[1];
    if (exec && /--app=/.test(exec)) bin = which(exec.split(/\s+/)[0]);
  } catch { /* no launcher yet */ }
  bin ??= BROWSERS.map(which).find(Boolean);
  if (!bin) return false;
  const dir = screenProfile();
  seedScreenProfile(dir);
  try {
    spawn(bin, [`--user-data-dir=${dir}`, '--profile-directory=Default', '--no-first-run', '--no-default-browser-check', '--disable-extensions', `--app=${url}`],
      { env, detached: true, stdio: 'ignore' }).unref();
    return true;
  } catch { return false; }
}

export function installApp({ url, browser, profile = 'Default' }) {
  if (platform() !== 'linux') {
    throw new Error(
      'a desktop entry is Linux-only for now - open the address in your browser ' +
      'and use its own "install" menu item');
  }
  const bin = browser ? which(browser) || browser : BROWSERS.map(which).find(Boolean);
  // Without a chromium-family browser there is no bare window to be had, but
  // an entry that opens the right address in the right browser still beats
  // remembering a port.
  const dir = windowProfile();
  if (bin) seedWindowProfile(dir);
  const exec = bin
    ? `${bin} --user-data-dir=${dir} --profile-directory=${profile} --no-first-run --disable-extensions --app=${url}`
    : `xdg-open ${url}`;

  const entry = [
    '[Desktop Entry]',
    'Version=1.0',
    'Type=Application',
    'Name=helm',
    'GenericName=Coding agents',
    'Comment=every coding agent, one place - the helm running on this machine',
    `Exec=${exec}`,
    `Icon=${ICON}`,
    ...(bin ? [`StartupWMClass=${wmClass(url, profile)}`] : []),
    'Categories=Development;',
    'Keywords=helm;agents;claude;codex;',
    'Terminal=false',
    '',
  ].join('\n');

  mkdirSync(appsDir(), { recursive: true });
  const file = join(appsDir(), ENTRY);
  writeFileSync(file, entry, { mode: 0o644 });
  const icons = installIcons();

  // Both are caches of what we just wrote; a launcher that reads the files
  // directly does not need either, and one that does will be stale until the
  // next login without them.
  run('update-desktop-database', [appsDir()]);
  run('gtk-update-icon-cache', ['-f', '-t', join(dataHome(), 'icons', 'hicolor')]);

  return { file, icons: icons.length, browser: bin, url, windowed: !!bin };
}

/**
 * A launcher from an earlier Helm opens Chromium's bar or buttons across the
 * top: one without the window profile, or one that opens Helm installed as a
 * web app. One without --disable-extensions loads the owner's add-ons. Each
 * start rewrites it as a plain window.
 */
export function refreshAppLauncher({ url }) {
  if (platform() !== 'linux') return { updated: false };
  let text;
  try { text = readFileSync(join(appsDir(), ENTRY), 'utf8'); } catch { return { updated: false }; }
  const exec = text.match(/^Exec=(.*)$/m)?.[1]?.trim() ?? '';
  if (/(^|\s)--app=/.test(exec) && exec.includes(`--user-data-dir=${windowProfile()} `) && /(^|\s)--disable-extensions(\s|$)/.test(exec)) return { updated: false };
  // Only the Helm the launcher opens may rewrite it: a test copy on another
  // port or folder shares this desktop.
  const opens = text.match(/^X-Helm-Url=(.*)$/m)?.[1]?.trim() ?? exec.match(/--app=(\S+)/)?.[1];
  const profile = exec.match(/--user-data-dir=(\S+)/)?.[1];
  if (opens !== url || (profile && profile !== windowProfile())) return { updated: false };
  const bin = exec.split(/\s+/)[0];
  if (!bin || bin === 'xdg-open') return { updated: false };
  installApp({ url, browser: bin });
  return { updated: true };
}

/**
 * Launcher icons are copies, made once: ours at `helm app`, and Chromium's
 * own when the owner installs Helm from the app window's menu. Chromium never
 * redraws its copy, so a new logo reached the app and never the launcher.
 * Each start puts the current logo in both, once per logo.
 */
export function refreshAppIcons() {
  if (platform() !== 'linux') return { refreshed: 0 };
  const from = assets();
  const big = join(from, 'icon-512.png');
  if (!existsSync(big)) return { refreshed: 0 };
  const stamp = join(HELM_DIR, 'app-icons.stamp');
  const logo = createHash('sha256').update(readFileSync(big)).digest('hex');
  try { if (readFileSync(stamp, 'utf8') === logo) return { refreshed: 0 }; } catch { /* first start */ }

  let refreshed = existsSync(join(appsDir(), ENTRY)) ? installIcons().length : 0;
  const magick = which('magick') || which('convert');
  const svg = join(from, 'icon.svg');
  const rsvg = which('rsvg-convert');
  let entries = [];
  try { entries = readdirSync(appsDir()).filter((f) => f.startsWith('chrome-') && f.endsWith('.desktop')); } catch { /* no launchers */ }
  for (const name of entries) {
    const text = readFileSync(join(appsDir(), name), 'utf8');
    // Only apps installed from Helm's own window profile are Helm.
    if (!text.includes(`--user-data-dir=${windowProfile()} `)) continue;
    const icon = text.match(/^Icon=(.+)$/m)?.[1]?.trim();
    if (!icon || icon.includes('/')) continue;
    let sizes = [];
    try { sizes = readdirSync(join(dataHome(), 'icons', 'hicolor')).filter((s) => /^\d+x\d+$/.test(s)); } catch { /* none */ }
    for (const size of sizes) {
      const dest = join(iconDir(size), `${icon}.png`);
      if (!existsSync(dest)) continue;
      const px = size.split('x')[0];
      const drawn = (magick && run(magick, [big, '-resize', `${px}x${px}`, dest]))
        || (rsvg && existsSync(svg) && run(rsvg, ['-w', px, '-h', px, '-o', dest, svg]));
      if (!drawn) copyFileSync(big, dest);
      refreshed += 1;
    }
  }
  if (refreshed) run('gtk-update-icon-cache', ['-f', '-t', join(dataHome(), 'icons', 'hicolor')]);
  mkdirSync(HELM_DIR, { recursive: true });
  writeFileSync(stamp, logo);
  return { refreshed };
}

/** Take the launcher and its icons away again. */
export function removeApp() {
  const file = join(appsDir(), ENTRY);
  const had = existsSync(file);
  rmSync(file, { force: true });
  let icons = 0;
  for (const size of [...SHIPPED.map(([s]) => s), 'scalable', ...RESIZED.map((p) => `${p}x${p}`)]) {
    for (const ext of ['png', 'svg']) {
      const dest = join(iconDir(size), `${ICON}.${ext}`);
      if (existsSync(dest)) { rmSync(dest, { force: true }); icons += 1; }
    }
  }
  run('update-desktop-database', [appsDir()]);
  return { removed: had, icons };
}
