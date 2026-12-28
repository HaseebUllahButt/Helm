// The owner's Dot is one always-on ChatGPT chat. These functions run inside
// that page. Each Helm chat has its own tab, so many chats can write at once.
export const DOT_HOME = 'https://chatgpt.com/dots/home';

/** What the page shows now: ready, signed out, or still loading. */
export function dotState() {
  return {
    ready: !!document.querySelector('.ProseMirror[aria-label="Message"]') && !!document.querySelector('article.message-row'),
    signedOut: /^\/auth\//.test(location.pathname) || !!document.querySelector('[data-testid="login-button"], a[href*="/auth/login"]'),
    url: location.href,
  };
}

/**
 * Put one message in the Dot chat and wait until the chat shows it. The tag
 * makes a retry safe: a message that is already there is not sent again.
 */
export async function dotSend({ text, tag }) {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const mine = () => [...document.querySelectorAll('article.message-row.self')].findLast((a) => a.innerText.includes(`#${tag}`));
  const shown = (row) => ({ ok: true, time: row.querySelector('time')?.dateTime ?? null });
  const work = async () => {
    if (mine()) return shown(mine());
    const editor = document.querySelector('.ProseMirror[aria-label="Message"]');
    if (!editor) return { ok: false, sent: false, reason: 'The Dot message box is missing.' };
    const draft = editor.innerText.trim();
    if (draft && !draft.startsWith('[Helm')) return { ok: false, sent: false, reason: 'The Dot message box has unsent text.' };
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    document.execCommand('insertText', false, text);
    await pause(100);
    const flat = (s) => s.replace(/\s+/g, '');
    if (flat(editor.innerText) !== flat(text)) return { ok: false, sent: false, reason: 'The Dot message box did not take the full text.' };
    let button;
    for (let i = 0; i < 30; i++, await pause(100)) {
      button = document.querySelector('button[aria-label="Send"]');
      if (button && !button.disabled && button.getAttribute('aria-disabled') !== 'true') break;
      button = null;
    }
    if (!button) return { ok: false, sent: false, reason: 'The Dot Send button did not turn on.' };
    button.click();
    for (let i = 0; i < 75; i++, await pause(200)) if (mine()) return shown(mine());
    return { ok: false, sent: null, reason: 'The Dot chat did not show the message.' };
  };
  // Two messages from one tab go one after the other.
  const turn = (window.__helmDot ?? Promise.resolve()).then(work, work);
  window.__helmDot = turn.catch(() => {});
  return turn;
}

/** Dot's messages that name this tag, oldest first. Wait up to `ms` for a finished one after `seen` messages. */
export async function dotReplies({ tag, seen = 0, ms = 0 }) {
  const pause = (n) => new Promise((r) => setTimeout(r, n));
  const read = () => [...document.querySelectorAll('article.message-row[data-dot-message]')]
    .map((a) => ({ time: a.querySelector('time')?.dateTime ?? null, text: (a.querySelector('.message-bubble-content') ?? a).innerText.trim() }))
    .filter((m) => m.text.includes(`#${tag}`));
  const end = Date.now() + ms;
  let last = '', same = 0;
  for (;;) {
    const now = read(), key = JSON.stringify(now);
    same = key === last ? same + 1 : 0;
    last = key;
    // Dot writes its answer in pieces. Return it when it stops changing.
    if (now.length > seen && same >= 3) return now;
    if (Date.now() >= end) return ms ? [] : now;
    await pause(400);
  }
}

export const inPage = (fn, arg) => `(${fn})(${JSON.stringify(arg ?? null)})`;
