// Helm's controls use the screen viewer's window.relayViewer API.
//
// The window works like a virtual machine's window, because the owner's
// desktop runs on shortcuts:
// - It opens with control on: keys and the mouse go to the other machine at
//   once. No card to click first.
// - Super keys and the browser's own keys (Ctrl+W, Ctrl+T) need fullscreen
//   plus the browser's keyboard lock. On Wayland the lock asks the desktop
//   to let shortcuts through (niri, sway and Hyprland allow it). The window
//   tries at once; a browser that wants a click first gets it from the
//   first click or key press, and that click is not sent on.
// - Take the lock again on focus. If fullscreen ends on its own, ask for it
//   again so the desktop can pass shortcuts to the window.
// - Super+Ctrl+Esc gives the keys back. Niri handles that shortcut itself.
//   Where the page receives it, it releases the lock and leaves fullscreen.
// screen-relay's own toolbar stays for scaling, screenshots and Release control.
(() => {
  const params = new URLSearchParams(location.search);
  const name = params.get('name') || 'Remote';
  document.title = `${name} screen`;
  const screen = document.getElementById('screen');
  const viewer = window.relayViewer;
  const lockable = !!navigator.keyboard?.lock;
  const controlButton = document.querySelector('[data-action="control"]');

  const el = (tag, attrs = {}, text = '') => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    if (text) node.textContent = text;
    return node;
  };

  // The bar while Super keys stay on this computer.
  const bar = el('div', { id: 'helm-bar', role: 'status' });
  const barText = el('span');
  const again = el('button', { type: 'button', class: 'helm-primary' }, 'Send all keys');
  bar.append(barText, again);
  bar.hidden = true;

  const hint = el('div', { id: 'helm-hint', role: 'status' });
  hint.hidden = true;
  document.body.append(bar, hint);
  let hintTimer = 0;
  const say = (text, ms = 3500) => {
    hint.textContent = text;
    hint.hidden = false;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => { hint.hidden = true; }, ms);
  };
  const showBar = (text) => { barText.textContent = text; bar.hidden = false; };

  // wanted: the owner wants all keys there. locked: the browser holds them.
  let wanted = lockable;
  let locked = false;
  let grabbing = false;
  let retryGrab = false;
  let tryGesture = true;
  let swallowUp = -1;

  function unlock() {
    if (locked || grabbing) navigator.keyboard.unlock();
    locked = false;
  }

  async function grab({ quiet = false, gesture = false } = {}) {
    if (!wanted || !document.hasFocus()) return;
    if (grabbing) {
      retryGrab = true;
      return;
    }
    if (gesture) tryGesture = false;
    grabbing = true;
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
      if (!wanted || !document.hasFocus()) return;
      await navigator.keyboard.lock();
      if (!wanted || !document.hasFocus() || !document.fullscreenElement) {
        unlock();
        return;
      }
      locked = true;
      tryGesture = true;
      bar.hidden = true;
      screen?.focus();
      if (!quiet) say(`All keys go to ${name}. Super+Ctrl+Esc gives them back.`);
    } catch {
      unlock();
      if (wanted && document.hasFocus()) showBar("Super keys work here. Select Send all keys to try again.");
    } finally {
      grabbing = false;
      if (retryGrab) {
        retryGrab = false;
        if (!locked) void grab({ quiet: true });
      }
    }
  }

  async function giveBack(text) {
    wanted = false;
    unlock();
    screen?.blur();
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    if (wanted) return;
    clearTimeout(hintTimer);
    hint.hidden = true;
    showBar(text);
    screen?.focus();
  }

  function takeKeys() {
    if (controlButton?.getAttribute('aria-pressed') === 'false') viewer?.setViewOnly(false);
    wanted = lockable;
    void grab({ gesture: true });
  }

  const closeButton = document.querySelector('#helm-close-screen');
  if (closeButton) {
    closeButton.hidden = false;
    closeButton.addEventListener('click', () => window.close());
  }
  if (lockable) document.querySelector('[data-action="fullscreen"]')?.addEventListener('click', (e) => {
    if (controlButton?.getAttribute('aria-pressed') === 'false') return;
    e.stopPropagation();
    if (document.fullscreenElement) void giveBack(`Super keys work here. Other keys go to ${name}.`);
    else takeKeys();
  });

  viewer?.setViewOnly(false);
  if (!lockable) say(`This browser keeps Super keys here. Other keys go to ${name}.`, 6000);
  screen?.focus();
  // Some browsers allow fullscreen with no click. Others wait for the first one.
  if (wanted) void grab();

  again.addEventListener('click', takeKeys);

  // Capture phase on window: these run before the viewer sends anything on.
  window.addEventListener('pointerdown', (e) => {
    if (!wanted || locked || grabbing || !tryGesture || document.fullscreenElement || e.target !== screen) return;
    // This click only fills the screen; the layout changes under it, so it
    // would land somewhere else on the other machine.
    e.preventDefault();
    e.stopImmediatePropagation();
    swallowUp = e.pointerId;
    void grab({ gesture: true });
  }, true);
  window.addEventListener('pointerup', (e) => {
    if (e.pointerId !== swallowUp) return;
    swallowUp = -1;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);

  window.addEventListener('pointercancel', (e) => {
    if (e.pointerId === swallowUp) swallowUp = -1;
  }, true);

  const typing = (t) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
  const keys = (e) => {
    if (e.code === 'Escape' && e.ctrlKey && e.metaKey) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.type === 'keydown' && wanted) void giveBack(`Super keys work here. Other keys go to ${name}.`);
      return;
    }
    if (e.type === 'keydown' && wanted && !locked && !grabbing && tryGesture) void grab({ gesture: true });
    // A key pressed while a toolbar button has focus still goes to the
    // screen; Enter, Space, Tab and Esc stay with the button.
    const local = typing(e.target) || e.target?.closest?.('#helm-bar')
      || (e.target instanceof HTMLButtonElement && /^(Enter|NumpadEnter|Space|Tab|Escape)$/.test(e.code));
    if (e.target !== screen && screen && !local) {
      e.preventDefault();
      e.stopImmediatePropagation();
      screen.focus();
      screen.dispatchEvent(new KeyboardEvent(e.type, {
        key: e.key, code: e.code, location: e.location, repeat: e.repeat,
        ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey,
        bubbles: true, cancelable: true,
      }));
    }
  };
  window.addEventListener('keydown', keys, true);
  window.addEventListener('keyup', keys, true);

  document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement) return;
    unlock();
    void grab({ quiet: true });
  });
  // Release the old Wayland lock so a return to the window can take a new one.
  window.addEventListener('blur', unlock);
  // The toolbar's Release control: the keys must come back here too, or the
  // lock keeps shortcuts that the viewer then drops.
  // Take control there sends all keys again.
  let watching = false;
  if (controlButton) new MutationObserver(() => {
    const control = controlButton.getAttribute('aria-pressed') !== 'false';
    if (!control && !watching) {
      watching = true;
      void giveBack(`You only watch ${name}. Your keys work here.`);
    } else if (control && watching) {
      watching = false;
      bar.hidden = true;
      wanted = lockable;
      void grab({ gesture: true });
    }
  }).observe(controlButton, { attributes: true, attributeFilter: ['aria-pressed'] });
  window.addEventListener('focus', () => {
    screen?.focus();
    void grab({ quiet: true });
  });
})();
