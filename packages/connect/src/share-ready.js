/**
 * Open a new link until it answers. Its first visit makes Caddy fetch a
 * certificate (6-10 s, sometimes more); until then the handshake hangs or
 * ends in a TLS alert, which looks the same as a VM that was never set up.
 * Only time tells them apart, so wait before saying anything went wrong.
 *
 * Resolves to { state, code }: live, no-app, offline, missing, conflict,
 * certificate or unreachable.
 */
export async function linkReady(url, { wait = 60_000, every = 1000, get = fetch, onWait = () => {} } = {}) {
  const until = Date.now() + wait;
  let told = false;
  for (;;) {
    const left = until - Date.now();
    const seen = await visit(url, get, Math.max(1000, Math.min(30_000, left)));
    if (['live', 'no-app', 'conflict'].includes(seen.state)) return seen;
    if (Date.now() + every >= until) return seen;
    if (!told) { told = true; onWait(seen); }
    await new Promise((resolve) => setTimeout(resolve, every));
  }
}

async function visit(url, get, timeout) {
  try {
    const r = await get(url, { redirect: 'manual', signal: AbortSignal.timeout(timeout) });
    await r.body?.cancel?.();
    // The hub names its own pages; anything else came from the app. An
    // older hub does not, and its only 502 is "nothing answered".
    const page = r.headers.get('x-helm-link');
    return { state: page || (r.status === 502 ? 'no-app' : 'live') };
  } catch (err) {
    const code = err.cause?.code || err.code || err.name || String(err.message);
    const tls = /SSL|TLS|CERT/i.test(code);
    return { state: tls ? 'certificate' : 'unreachable', code };
  }
}

/** What to print for a link that is not live, in the owner's words. */
export function linkProblem({ state, code }, { name, port, where }) {
  if (state === 'no-app') return `The link works. Nothing answered on port ${port} on ${where}. Start the app there.`;
  if (state === 'conflict') return `Another machine also uses the name "${name}". Stop one link or pick another name.`;
  if (state === 'missing' || state === 'offline') return `Helm saved the link, but your VM cannot reach ${where} for it yet. Check that Helm runs there, then open the link again.`;
  if (state === 'certificate') return `The link is saved but not ready. Your VM has no secure certificate for it yet (${code}).\n  Open the link again in a few minutes. If no Spin ever opens, run \`helm share setup\` once on your VM.`;
  return `Helm saved the link, but your VM did not answer in time (${code}).\n  Check that the VM is online, then open the link again.`;
}
