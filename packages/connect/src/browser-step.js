/**
 * A step that only the owner may take in a browser tab: a sign-in, a code, a
 * payment. The machine that has the tab watches the page and says when the
 * step is over. The owner can also press Done on the card.
 * docs/browser-use.md has the rules.
 *
 * It must never take a tab away from an owner who is in the middle of
 * something. So a page that still shows a sign-in, code or card field, text
 * the owner typed, or work in progress is never a finished one. A step that
 * Helm ends too late costs one tap; one it ends too early costs trust.
 */

/** Times in ms. `still`: the page did not change. `idle`: the owner did not touch it. */
export const STEP_TIMES = { every: 500, still: 3000, idle: 2000, away: 8000, unsure: 15_000 };

/** Read in the page, in every frame. It also notes what the owner types from now on. */
export function stepProbe() {
  const mine = window.__helmStep ||= (() => {
    const state = { at: 0, typed: new Set() };
    const used = event => { if (event.isTrusted) state.at = Date.now(); };
    for (const kind of ['pointerdown', 'keydown', 'wheel', 'touchstart']) addEventListener(kind, used, { capture: true, passive: true });
    addEventListener('input', event => { used(event); if (event.isTrusted) state.typed.add(event.composedPath()[0]); }, { capture: true, passive: true });
    return state;
  })();
  const visible = el => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1 && (el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ?? true); };
  const fields = [], buttons = []; let count = 0;
  const walk = root => {
    for (const el of root.querySelectorAll('*')) {
      count++;
      if (el.shadowRoot && !el.id.startsWith('__helm')) walk(el.shadowRoot);
      if (el.localName === 'input') (['submit', 'button', 'image'].includes(el.type) ? buttons : fields).push(el);
      else if (el.localName === 'button' || el.getAttribute('role') === 'button') buttons.push(el);
    }
  };
  walk(document);
  const names = el => [el.name, el.id, el.placeholder, el.getAttribute('aria-label'), ...[...(el.labels || [])].map(label => label.textContent)].join(' ').slice(0, 400);
  const auto = el => (el.getAttribute('autocomplete') || '').toLowerCase();
  const open = fields.filter(el => !el.disabled && !['hidden', 'checkbox', 'radio'].includes(el.type) && visible(el));
  const signInPage = /log.?in|sign.?in|auth|sso|account|identifier/i.test(location.hostname + location.pathname)
    || /\b(?:log|sign).?in\b/i.test(document.title) || /[?&](?:mode|action|view)=(?:log|sign).?in\b/i.test(location.search);
  const code = el => auto(el).includes('one-time-code')
    || ['text', 'tel', 'number'].includes(el.type) && /\b(?:otp|totp|2fa|mfa|pass ?code|one.?time.{0,12}(?:code|password)|(?:verification|auth\w*|login|sign.?in|sms|6.digit) ?-?_?code)\b/i.test(names(el));
  const login = open.some(el => el.type === 'password' || code(el) || signInPage && (el.type === 'email' || auto(el).includes('username')))
    || open.filter(el => el.maxLength === 1).length >= 4;
  const pay = open.some(el => auto(el).startsWith('cc-') || /card.?number|\bcvc\b|\bcvv\b|security.?code|expir(?:y|ation)/i.test(names(el)));
  const label = el => (el.value && el.localName === 'input' ? el.value : el.textContent || '').replace(/\s+/g, ' ').trim();
  const confirm = buttons.some(el => /^(?:pay(?: now| .{1,16})?|place (?:your )?order|buy now|confirm(?: (?:order|payment|and pay|purchase))|complete (?:order|purchase|payment)|submit (?:order|payment))$/i.test(label(el)) && !el.disabled && visible(el));
  for (const el of mine.typed) if (!el.isConnected) mine.typed.delete(el);
  const typed = [...mine.typed].some(el => visible(el) && String(el.value ?? el.textContent ?? '').trim());
  const words = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
  const busy = words.length < 300 && /loading|please wait|signing (?:you )?in|redirecting|processing|verifying|one moment|just a moment/i.test(words)
    || [...document.querySelectorAll('[aria-busy=true],[role=progressbar]')].some(visible);
  return { login, pay, confirm, typed, busy, at: mine.at, ready: document.readyState, size: `${count}/${Math.round(words.length / 40)}` };
}

/** Every frame of the page as one read. A frame that did not answer is `unsure`. */
export function joinProbes(probes) {
  const read = probes.filter(Boolean), any = key => read.some(p => p[key]);
  return { login: any('login'), pay: any('pay'), confirm: any('confirm'), typed: any('typed'), busy: any('busy'),
    at: Math.max(0, ...read.map(p => p.at)), loading: !probes[0] || probes[0].ready === 'loading', slow: probes[0]?.ready !== 'complete',
    unsure: read.length < probes.length, size: read.map(p => p.size).join() };
}

/** The address as a place in the site: the page's own #anchors do not count, the #/pages of an app do. */
export const placeOf = url => { try { const u = new URL(url); return u.origin + u.pathname + u.search + (/^#!?\//.test(u.hash) ? u.hash : ''); } catch { return String(url); } };

/**
 * One look at the page. `step` keeps what was seen: `url` where it began,
 * `login` and `pay` when such a field showed, `sig` and `since` for "did not
 * change". Returns why the step is over, or null.
 */
export function stepOver(step, page, now, times = STEP_TIMES) {
  if (page.login) step.login = true;
  if (page.pay) step.pay = true;
  // The last touch counts also when it opened a new page.
  step.at = Math.max(step.at || 0, page.at, page.ownerAt || 0);
  const sig = [page.url, page.title, page.size, page.login, page.pay, page.typed].join('|');
  if (sig !== step.sig) { step.sig = sig; step.since = now; }
  if (page.login || page.pay || page.typed || page.loading || page.busy || page.captcha || page.dialog) return null;
  const still = now - step.since, idle = now - step.at;
  // The page can still be on its way, or the agent named another sign of the end.
  const signingIn = /log.?in|sign.?in|auth|sso|challenge|verif|2fa|mfa|otp|checkpoint/i.test(placeOf(page.url).split('?')[0]);
  const wait = page.fetching || page.slow || page.unsure || signingIn || step.until ? times.unsure : times.still;
  if (still < wait) return null;
  if (step.login && idle >= times.idle) return 'signed-in';
  if (page.confirm || idle < times.away) return null;
  if (step.pay) return 'form-gone';
  return placeOf(page.url) !== placeOf(step.url) ? 'moved' : null;
}

/** `--until`: an address, or page text or the name of a control. */
export function untilSpec(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text || text.length > 500) throw new Error('--until needs an address, page text or the name of a control');
  return /^(?:https?:\/\/|\/)|^[\w-]+(?:\.[\w-]+)+(?:[/:?#]|$)/.test(text) ? { url: text } : { text };
}

/** Why a step ended, in words for the agent. */
export const STEP_ENDS = {
  until: 'The page shows what you waited for.',
  'signed-in': 'The sign-in form is gone.',
  'form-gone': 'The payment form is gone.',
  moved: 'The page moved on, and the owner stopped using it.',
  back: 'The owner gave the tab back.',
  closed: 'The owner closed the tab.',
  done: 'The owner says the step is done. Check the page before you go on.',
  wrote: 'The owner wrote a message in the chat.',
};
