import type { Environment } from './client';

/** The pages that Settings opens. On a computer they sit beside the list. */
export type SettingsPage = 'owner' | 'network-settings' | 'tools' | 'schedules' | 'keys' | 'appearance' | 'voice'
  | 'machines' | 'devices' | 'guests' | 'links' | 'updates' | 'connection';
/** Where a setting is: a page, Usage, the Dashboard, the front page, or the page of a machine. */
export type SettingsPlace = SettingsPage | 'usage' | 'dashboard' | 'brain' | 'app-settings' | 'machine';

export const PAGE_NAMES: Record<SettingsPlace, string> = {
  owner: 'Your preferences', 'network-settings': 'Agent defaults', tools: 'Tools', schedules: 'Schedules', keys: 'Shared keys',
  appearance: 'Appearance', voice: 'Voice typing', machines: 'Machines', devices: 'Devices', guests: 'Guest access',
  links: 'Spins', updates: 'Updates', connection: 'Connection', usage: 'Usage', dashboard: 'Dashboard',
  brain: 'Helm brain', 'app-settings': 'Settings', machine: 'Machine settings',
};

export const SETTINGS_PAGES = new Set<string>(['owner', 'network-settings', 'tools', 'schedules', 'keys', 'appearance', 'voice',
  'machines', 'devices', 'guests', 'links', 'updates', 'connection'] satisfies SettingsPage[]);

/** The front page, group by group. */
export const SETTINGS_GROUPS: [string, SettingsPlace[]][] = [
  ['Usage', ['usage', 'dashboard']],
  ['Agents', ['owner', 'network-settings', 'tools', 'schedules', 'keys', 'brain']],
  ['This device', ['appearance', 'voice']],
  ['Machines and people', ['machines', 'devices', 'guests', 'links']],
  ['Helm', ['updates', 'connection']],
];

export interface Setting { name: string; place: SettingsPlace; /** The `id` of its row; without it, the page itself. */ row?: string; words: string }

/** Every setting that search finds, here and in the search box of the app. A new row needs a line here. */
export const SETTINGS: Setting[] = [
  { name: 'Usage', place: 'usage', words: 'cost tokens spend money bill' },
  { name: 'Limits', place: 'usage', row: 'limits', words: 'left reset account allowance 5 hours week balancer' },
  { name: 'Spending', place: 'usage', row: 'spending', words: 'cost tokens turns model price plan' },
  { name: 'Dashboard', place: 'dashboard', words: 'machines compute cpu memory gpu load limits balancer accounts' },
  { name: 'Your preferences', place: 'owner', words: 'owner plain english keeper agents rules list' },
  { name: 'Learn from my chats', place: 'owner', row: 'learn', words: 'keeper preferences automatic' },
  { name: 'Agent defaults', place: 'network-settings', words: 'model thinking permissions speed effort start new chats' },
  { name: 'Models in the picker', place: 'network-settings', words: 'model list approved choose add new models' },
  { name: 'Sign in to Codex', place: 'network-settings', row: 'codex-login', words: 'log in login openai account' },
  { name: 'Tools', place: 'tools', words: 'commands registry scripts agents helm tools' },
  { name: 'Schedules', place: 'schedules', words: 'trigger event task webhook timer' },
  { name: 'Helm brain', place: 'brain', words: 'network agent vm set up' },
  { name: 'Shared keys', place: 'keys', words: 'secret api key password access' },
  { name: 'Appearance', place: 'appearance', words: 'look colour color' },
  { name: 'Theme', place: 'appearance', row: 'theme', words: 'dark light tokyo night auto colour color' },
  { name: 'Diff colours', place: 'appearance', row: 'diff', words: 'green red blue orange colors blind' },
  { name: 'Agent steps', place: 'appearance', row: 'steps', words: 'show hide commands terminal tools helpers thinking simple text' },
  { name: 'Lists', place: 'appearance', row: 'density', words: 'compact roomy density' },
  { name: 'Chat width', place: 'appearance', row: 'width', words: 'wide normal' },
  { name: 'Sidebar picture', place: 'appearance', row: 'sidebar', words: 'customize header photo artwork logo' },
  { name: 'Notifications', place: 'app-settings', row: 'notifications', words: 'alerts push notify this device sound' },
  { name: 'Voice typing', place: 'voice', words: 'speech input dictation microphone groq key' },
  { name: 'Machines', place: 'machines', words: 'computers laptop vm server' },
  { name: 'Machine name', place: 'machine', row: 'name', words: 'rename computer ssh' },
  { name: 'Machine type', place: 'machine', row: 'type', words: 'computer always-on server vm' },
  { name: 'Browser for agents', place: 'machine', row: 'browser', words: 'own browser chrome main' },
  { name: 'Admin password', place: 'machine', row: 'admin', words: 'sudo root' },
  { name: 'Devices', place: 'devices', words: 'phone paired key link pairing' },
  { name: 'Pair a device', place: 'devices', row: 'pair', words: 'phone qr code link add' },
  { name: 'Screen lock sign-in', place: 'devices', row: 'passkey', words: 'passkey fingerprint face' },
  { name: 'Add a computer', place: 'devices', row: 'computer', words: 'join command machine install' },
  { name: 'Guest access', place: 'guests', words: 'temporary link invite revoke' },
  { name: 'Spins', place: 'links', words: 'share spin private public link forward port' },
  { name: 'Updates', place: 'updates', words: 'version upgrade machines github' },
  { name: 'Coding tools', place: 'updates', row: 'coding-tools', words: 'claude codex version update cli automatic' },
  { name: 'Connection', place: 'connection', words: 'details check network address version' },
  { name: 'Save support report', place: 'connection', row: 'report', words: 'problem help download' },
];

/** The settings for these words: a match in the name comes first. */
export function findSettings(query: string): Setting[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const rank = (s: Setting) => {
    const name = s.name.toLowerCase(), all = `${name} ${s.words} ${PAGE_NAMES[s.place].toLowerCase()}`;
    if (!words.every(w => all.includes(w))) return -1;
    return name.startsWith(words[0]) ? 0 : words.every(w => name.includes(w)) ? 1 : 2;
  };
  return SETTINGS.map(s => ({ s, at: rank(s) })).filter(x => x.at >= 0).sort((a, b) => a.at - b.at).map(x => x.s);
}

/** The row that the next page shows first; see `Page`. */
let aim: string | undefined;
export const aimAt = (id?: string) => { aim = id; };
export const takeAim = () => { const id = aim; aim = undefined; return id; };

/** Does Helm on a machine need the owner before it can update? */
export const updateBlocked = (e: Environment) => !!(e.online && (e.info.version?.dirty || e.info.sync?.reason || e.info.sync?.diverged));
/** All machines in one word. */
export function updateState(envs: Environment[]): 'Needs you' | 'Updating' | 'Up to date' {
  if (envs.some(updateBlocked)) return 'Needs you';
  return new Set(envs.filter(e => e.online && e.info.version).map(e => e.info.version!.commit)).size > 1 ? 'Updating' : 'Up to date';
}
