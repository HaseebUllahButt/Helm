// Helm in the owner's own browser. Helm's agents open tabs here, in the
// background, in a folded tab group for each chat (named after the chat), and
// drive them through Chromium's debugger channel. The owner clicks the add-on
// button on an agent tab to hold it: the agent waits until they click again. The owner's own tabs stay theirs: this add-on attaches
// only to tabs Helm opened, and to popups those tabs open.
//
// Helm writes helm-link.json into this folder: the port of its local link
// and a key. Each connection proves both sides hold the key before this
// add-on obeys anything.

const GROUP = 'Helm';
const COLORS = ['blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
const STORE = 'helmTabs';
const PROFILE = 'helmProfile';
/** The tabs, saved for the add-on's own reload: that empties session storage. */
const RELOAD = 'helmReloadTabs';
const enc = new TextEncoder();
/** Tabs Helm drives: tabId -> { targetId, group, held }. Kept in session storage, so a worker restart keeps them. */
const tabs = new Map();
let socket = null, ready = false, key = null, retryAt = 0, quickUntil = 0, timer = null, profile = null;

const hex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
const nonce = () => hex(crypto.getRandomValues(new Uint8Array(16)));
/**
 * This profile's own mark. Each profile of the browser runs its own copy of
 * the add-on; Helm finds the profile folder by this mark in the add-on's
 * storage files there. No four letters repeat, so the storage never
 * compresses it and Helm reads it as it is.
 */
async function profileMark() {
  if (profile) return profile;
  const stored = (await chrome.storage.local.get(PROFILE).catch(() => ({})))[PROFILE];
  if (/^[0-9a-f]{32}$/.test(stored || '')) return profile = stored;
  let mark;
  do mark = nonce(); while ([...mark].some((_, i) => i + 4 <= mark.length && mark.indexOf(mark.slice(i, i + 4), i + 1) >= 0));
  await chrome.storage.local.set({ [PROFILE]: mark });
  return profile = mark;
}
async function sign(text) {
  const raw = new Uint8Array(key.match(/../g).map(pair => parseInt(pair, 16)));
  const secret = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', secret, enc.encode(text)));
}
const send = message => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
const say = (event, fields) => { if (ready) send({ event, ...fields }); };
const rows = () => [...tabs].map(([tabId, value]) => ({ tabId, ...value }));
const save = () => chrome.storage.session.set({ [STORE]: rows() }).catch(() => {});

async function targetOf(tabId) {
  const targets = await chrome.debugger.getTargets();
  return targets.find(t => t.tabId === tabId)?.id || `tab-${tabId}`;
}

async function attach(tabId) {
  try { await chrome.debugger.attach({ tabId }, '1.3'); }
  catch (error) {
    if (!/already attached/i.test(String(error?.message || error))) throw error;
    // A worker restart keeps the attachment; start it fresh so nothing half done stays on it.
    await chrome.debugger.detach({ tabId }).catch(() => {});
    await chrome.debugger.attach({ tabId }, '1.3');
  }
  // A background tab would otherwise slow its timers and stop drawing.
  await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  badge(tabId);
}

/** ON: an agent uses this tab. YOU: the owner holds it, and the agent waits. */
function badge(tabId) {
  const held = !!tabs.get(tabId)?.held;
  chrome.action.setBadgeText({ tabId, text: held ? 'YOU' : 'ON' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: held ? '#c2410c' : '#6d5efc' }).catch(() => {});
  chrome.action.setTitle({ tabId, title: held ? 'You hold this tab. The Helm agent waits. Click to give it back.' : 'A Helm agent uses this tab. Click to hold it: the agent waits until you click again.' }).catch(() => {});
}

/** The group of one chat: its name, colour and chat. Old Helm sends none: one shared "Helm" group. */
const groupOf = value => ({ title: String(value?.title || GROUP).slice(0, 40), color: COLORS.includes(value?.color) ? value.color : 'purple', key: typeof value?.key === 'string' ? value.key.slice(0, 120) : '' });

/** The group in this window that already holds a tab of the same chat. */
async function groupOfChat(key, windowId, except) {
  for (const [tabId, value] of tabs) {
    if (tabId === except || value.group?.key !== key) continue;
    const other = await chrome.tabs.get(tabId).catch(() => null);
    if (other?.windowId === windowId && other.groupId >= 0) return other.groupId;
  }
  return null;
}

/** A chat's tabs sit together in one folded group per window, out of the owner's way. */
async function group(tab, which) {
  try {
    const { title, color, key } = groupOf(which);
    // Two chats can have the same name and colour: a chat finds its group by its own tabs.
    const existing = key ? await groupOfChat(key, tab.windowId, tab.id) : (await chrome.tabGroups.query({ windowId: tab.windowId, title })).find(g => g.color === color)?.id ?? null;
    const groupId = await chrome.tabs.group({ tabIds: [tab.id], ...(existing != null ? { groupId: existing } : { createProperties: { windowId: tab.windowId } }) });
    const [active] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
    await chrome.tabGroups.update(groupId, { title, color, collapsed: active?.groupId !== groupId });
  } catch { /* the browser has no tab groups */ }
}

async function adopt(tab, fields = {}, which = null) {
  await attach(tab.id);
  const targetId = await targetOf(tab.id);
  tabs.set(tab.id, { targetId, group: groupOf(which) }); save();
  void group(tab, which);
  return { tabId: tab.id, targetId, url: tab.pendingUrl || tab.url || 'about:blank', title: tab.title || '', ...fields };
}

/** Hold a tab for the owner, or give it back. Helm hears it, and the agent waits while it is held. */
function setHeld(tabId, held) {
  const value = tabs.get(tabId); if (!value) return false;
  value.held = !!held; save(); badge(tabId);
  return true;
}

const commands = {
  async 'tabs.create'({ group: which } = {}) {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    let tab;
    if (win?.id != null) tab = await chrome.tabs.create({ windowId: win.id, url: 'about:blank', active: false });
    // A profile Helm loaded with no window: one window, not focused.
    else tab = (await chrome.windows.create({ url: 'about:blank', focused: false, state: 'normal' })).tabs[0];
    return adopt(tab, {}, which);
  },
  /** The owner asked to see this tab, or must act in it: bring it and its window to the front. */
  async 'tabs.show'({ tabId }) {
    if (!tabs.has(tabId)) return { shown: false };
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab.groupId >= 0) await chrome.tabGroups.update(tab.groupId, { collapsed: false }).catch(() => {});
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    return { shown: true };
  },
  /** Does the owner look at this tab: in front, in the window they use now? */
  async 'tabs.watched'({ tabId }) {
    const tab = tabs.has(tabId) && await chrome.tabs.get(tabId).catch(() => null);
    return { watched: !!tab?.active && !!(await chrome.windows.get(tab.windowId).catch(() => null))?.focused };
  },
  /** The chat was renamed: its group takes the new name. */
  async 'tabs.regroup'({ tabId, group: which }) {
    const value = tabs.get(tabId); if (!value) return { regrouped: false };
    value.group = groupOf(which); save();
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.groupId >= 0) await chrome.tabGroups.update(tab.groupId, { title: value.group.title }).catch(() => {});
    return { regrouped: true };
  },
  async 'tabs.hold'({ tabId, held }) { return { held: setHeld(tabId, held) && !!held }; },
  async 'tabs.close'({ tabId }) {
    if (!tabs.has(tabId)) return { closed: false };
    tabs.delete(tabId); save();
    await chrome.tabs.remove(tabId).catch(() => {});
    return { closed: true };
  },
  async cdp({ tabId, sessionId, method, params }) {
    if (!tabs.has(tabId)) throw new Error('Helm does not use this tab');
    return await chrome.debugger.sendCommand(sessionId ? { tabId, sessionId } : { tabId }, method, params || {}) || {};
  },
  async ping() { return {}; },
  async reload() {
    await chrome.storage.local.set({ [RELOAD]: rows() }).catch(() => {});
    setTimeout(() => chrome.runtime.reload(), 100); return {};
  },
};

async function hello(challenge) {
  const answer = nonce();
  const known = [];
  for (const [tabId, value] of tabs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab) known.push({ tabId, targetId: value.targetId, url: tab.url || 'about:blank', title: tab.title || '', held: !!value.held });
  }
  send({ type: 'hello', proof: await sign(`helm-extension:${challenge}`), nonce: answer, version: chrome.runtime.getManifest().version, userAgent: navigator.userAgent, profile: await profileMark().catch(() => null), tabs: known });
  return answer;
}

/**
 * One link at a time. The worker starts, the alarm fires and the retry timer
 * runs at once; two links would share the key and the nonce, and Helm would
 * drop the one that proved itself.
 */
let connecting = null, tabsKnown;
const known = new Promise(resolve => { tabsKnown = resolve; });
function connect() { return connecting ||= open().finally(() => { connecting = null; }); }

async function open() {
  await known; // Helm hears about every tab at once, or it opens the missing ones again.
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  if (Date.now() < retryAt) return;
  let link;
  try { link = await (await fetch(chrome.runtime.getURL('helm-link.json'), { cache: 'no-store' })).json(); } catch { retryAt = Date.now() + 5000; return; }
  if (!Number.isInteger(link?.port) || !/^[0-9a-f]{64}$/.test(link?.key || '')) { retryAt = Date.now() + 5000; return; }
  key = link.key; ready = false;
  const ws = new WebSocket(`ws://127.0.0.1:${link.port}/extension`);
  socket = ws;
  let expected = null;
  ws.onmessage = async ({ data }) => {
    let message; try { message = JSON.parse(data); } catch { return; }
    if (message.type === 'challenge') { expected = await sign(`helm-relay:${await hello(message.nonce)}`); return; }
    if (message.type === 'welcome') { ready = !!expected && message.proof === expected; if (!ready) ws.close(); else quickUntil = 0; return; }
    if (!ready || message.id == null) return;
    const run = commands[message.method];
    try { if (!run) throw new Error(`unknown command ${message.method}`); send({ id: message.id, result: await run(message.params || {}) }); }
    catch (error) { send({ id: message.id, error: String(error?.message || error) }); }
  };
  ws.onclose = event => {
    if (socket !== ws) return;
    socket = null; ready = false;
    // Helm restarts after every update: try again quickly for a minute.
    if (event.code === 4001) retryAt = Date.now() + 25000; else if (!quickUntil) quickUntil = Date.now() + 60000;
    soon();
  };
  ws.onerror = () => {};
}

/** Try again in a second while Helm is restarting; the alarm covers longer gaps. */
function soon() {
  clearTimeout(timer);
  if (Date.now() > quickUntil) return;
  timer = setTimeout(() => { chrome.runtime.getPlatformInfo(() => {}); void connect().finally(soon); }, 1000);
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (tabs.has(source.tabId)) say('cdp', { tabId: source.tabId, sessionId: source.sessionId, method, params });
});
chrome.debugger.onDetach.addListener((source, reason) => {
  if (!tabs.has(source.tabId)) return;
  tabs.delete(source.tabId); save();
  chrome.action.setBadgeText({ tabId: source.tabId, text: '' }).catch(() => {});
  say('detached', { tabId: source.tabId, reason });
});
chrome.tabs.onRemoved.addListener(tabId => {
  if (!tabs.has(tabId)) return;
  tabs.delete(tabId); save();
  say('removed', { tabId });
});
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (tabs.has(tabId) && (change.url || change.title)) say('updated', { tabId, url: tab.url, title: tab.title || '' });
  // The badge clears on each page load.
  if (tabs.has(tabId) && change.status === 'loading') badge(tabId);
});
// A popup an agent tab opens belongs to the same agent, in the same group.
// A link with target=_blank often has no opener tab; navigation names its source.
const popups = new Set();
function popup(tabId, openerTabId) {
  if (!ready || !tabs.has(openerTabId) || tabs.has(tabId) || popups.has(tabId)) return;
  popups.add(tabId);
  void chrome.tabs.get(tabId).then(tab => adopt(tab, { openerTabId }, tabs.get(openerTabId)?.group)).then(info => say('added', info)).catch(() => {}).finally(() => popups.delete(tabId));
}
chrome.tabs.onCreated.addListener(tab => { if (tab.openerTabId != null) popup(tab.id, tab.openerTabId); });
chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => popup(tabId, sourceTabId));
// The add-on button on an agent tab: the owner holds the tab, or gives it back.
chrome.action.onClicked.addListener(tab => {
  if (tab?.id == null || !tabs.has(tab.id)) return;
  const held = !tabs.get(tab.id).held;
  setHeld(tab.id, held);
  say('held', { tabId: tab.id, held });
});

chrome.alarms.create('helm-connect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => void connect());
chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => void connect());

/** The tabs from before this worker started: it was asleep, or the add-on loaded again. */
async function takeTabsBack() {
  const stored = (await chrome.storage.session.get(STORE).catch(() => ({})))[STORE] || [];
  for (const { tabId, targetId, group: which, held } of stored) if (await chrome.tabs.get(tabId).catch(() => null)) tabs.set(tabId, { targetId, group: groupOf(which), held: !!held });
  const reloaded = (await chrome.storage.local.get(RELOAD).catch(() => ({})))[RELOAD];
  if (!reloaded) return;
  await chrome.storage.local.remove(RELOAD).catch(() => {});
  // The browser gives each tab a random target id, so a tab number from an
  // earlier run of the browser never picks one of the owner's tabs.
  const targets = await chrome.debugger.getTargets();
  for (const { tabId, targetId, group: which, held } of reloaded) {
    if (tabs.has(tabId) || !targets.some(t => t.tabId === tabId && t.id === targetId)) continue;
    tabs.set(tabId, { targetId, group: groupOf(which), held: !!held });
    await attach(tabId).catch(() => tabs.delete(tabId));
  }
  save();
}

(async () => {
  await takeTabsBack().catch(() => {}); tabsKnown();
  quickUntil = Date.now() + 60000;
  await connect(); soon();
})();
