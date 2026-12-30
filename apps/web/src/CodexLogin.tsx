import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Client, Environment } from './client';
import { type LoginChoice, type ProfileList, signedIn, watchAccounts } from './accountsCache';
import { writeSelectionClipboard } from './copySelection';
import { EngineMark } from './EngineMark';
import { useDialog } from './useDialog';
import { errorMessage } from './errors';
import { Row } from './SettingsParts';

type Props = {
  client: Client;
  env: Environment;
  choices: LoginChoice[];
  onReady?: (list: ProfileList) => void;
  /** A row of a settings card, not a button of its own. */
  row?: boolean;
};

/** The first phone screen has no agent picker until the first chat. */
export function FirstCodexLogin({ client, env }: Pick<Props, 'client' | 'env'>) {
  const [choices, setChoices] = useState<LoginChoice[]>([]);
  useEffect(() => watchAccounts(client, env.id, r => setChoices(r.codexSignIns ?? []), () => {}), [client, env.id]);
  return <CodexLogin client={client} env={env} choices={choices} />;
}

export function CodexLogin({ client, env, choices, onReady, row }: Props) {
  const [active, setActive] = useState<LoginChoice | null>(null);
  if (!env.online || !choices.length) return null;
  return <>
    {choices.map(choice => row ? <Row key={choice.id} id="codex-login" icon={<EngineMark engine="codex" />}
      name={`Sign in to Codex${choice.id !== 'codex' ? ` · ${choice.label}` : ''}`} onClick={() => setActive(choice)} /> : (
      <button key={choice.id} type="button" className="ghost codex-login" onClick={() => setActive(choice)}>
        <EngineMark engine="codex" /> Log in to Codex{choice.id !== 'codex' && ' · ' + choice.label}
      </button>
    ))}
    {active && createPortal(<LoginDialog client={client} env={env} choice={active}
      close={() => setActive(null)} onReady={onReady} />, document.body)}
  </>;
}

type Reply = { state: 'done' | 'checking' | 'failed' | 'expired' } | { state: 'waiting'; id: string; code: string };
function LoginDialog({ client, env, choice, close, onReady }: Omit<Props, 'choices'> & {
  choice: LoginChoice; close: () => void;
}) {
  const dialog = useDialog(finish);
  const [attempt, setAttempt] = useState(0);
  const [code, setCode] = useState('');
  const [copy, setCopy] = useState('Copy code');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const list = useRef<ProfileList | null>(null);

  // Keep the code in this dialog only. Returning from the OpenAI tab
  // resumes the same attempt. A new attempt never reuses a failed code.
  useEffect(() => {
    if (!attempt) return;
    let stopped = false, renew = false, id = '', timer: number | undefined;
    const call = (action: string) => client.rpc<Reply>(env.id, 'codex.login', { action, profileId: choice.id, id }, 35_000);
    function cancel() {
      if (id) void call('cancel').catch(() => {});
    }
    async function check() {
      // Nobody reads a new code while Helm is out of sight.
      if (renew && document.hidden) { timer = window.setTimeout(check, 2000); return; }
      renew = false;
      try {
        const result = await call(id ? 'status' : 'start');
        if (result.state === 'waiting' && !id) {
          id = result.id;
          if (stopped) { cancel(); return; }
          setCode(result.code);
        }
        if (stopped) return;
        if (result.state === 'done') {
          id = '';
          setCode('');
          const updated = await client.rpc<ProfileList>(env.id, 'profile.list');
          if (stopped) return;
          list.current = updated;
          setDone(true);
        } else if (result.state === 'expired' || result.state === 'failed') {
          // A code lives 15 minutes. Get a new one while the dialog is open.
          id = '';
          setCode('');
          if (result.state === 'expired') { renew = true; timer = window.setTimeout(check, 1000); }
          else setError(`OpenAI refused the login on ${env.name}.`);
        } else {
          timer = window.setTimeout(check, 2000);
        }
      } catch (err) {
        if (stopped) return;
        setCode('');
        setError(errorMessage(err, { machine: env.name }));
      }
    }
    void check();
    return () => { stopped = true; clearTimeout(timer); cancel(); };
  }, [attempt, choice.id, client, env.id, env.name]);

  function finish() {
    close();
    if (list.current) {
      signedIn(env.id, list.current);
      onReady?.(list.current);
    }
  }
  const title = done ? 'Codex is ready' : 'Log in to Codex';
  return <div className="modal-back codex-login-back" onClick={e => { if (e.target === e.currentTarget) finish(); }}>
    <div className="modal" ref={dialog} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
      <div className="modal-title"><EngineMark engine="codex" /> {title}</div>
      <div className="modal-body">
        {done ? <>You can now use Codex on <b>{env.name}</b>.</> : code ? <>
          <div>On a device signed in to ChatGPT, open the OpenAI page below. Enter this code and approve access to <b>{env.name}</b>.</div>
          <div className="codex-code"><code>{code}</code>
            <button type="button" className="ghost" onClick={async () => {
              try { await writeSelectionClipboard({ text: code, html: code }); setCopy('Copied'); }
              catch { setCopy('Select the code'); }
            }}>{copy}</button>
          </div>
          <a href="https://auth.openai.com/codex/device" target="_blank" rel="noopener noreferrer">auth.openai.com/codex/device</a>
          <p>Enable device code login in ChatGPT security settings if needed.</p>
          <div role="status">Waiting for approval…</div>
        </> : error ? <div role="alert">{error}</div> : attempt ? <div role="status">Getting a code…</div> : <>
          Sign in on <b>{env.name}</b>. Anyone who controls this machine can use the saved login. Only continue if you trust them.
        </>}
      </div>
      <div className="modal-actions stacked">
        {!done && (!attempt || error) && <button type="button" className="primary" onClick={() => {
          setError(''); setCopy('Copy code'); setAttempt(n => n + 1);
        }}>{error ? 'Try again' : 'Sign in with a device code'}</button>}
        <button type="button" className={done ? 'primary' : 'ghost'} onClick={finish}>{done ? 'Done' : 'Cancel'}</button>
      </div>
    </div>
  </div>;
}
