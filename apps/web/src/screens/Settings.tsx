import { reloadApp } from '../reload';
import { CodexLogin } from '../CodexLogin';
import { type LoginChoice, watchAccounts } from '../accountsCache';
import { errorMessage } from '../errors';
import { useEffect, useState, lazy, Suspense } from 'react';
import { accountsFrom, type Account } from '../accounts';
import { EngineMark } from '../EngineMark';
import { PublicLinks } from '../PublicLinks';
import { DictationKey } from '../DictationKey';
import { BackIcon, Icon } from '../Icon';
import { Client, type Environment } from '../client';
import { engineOf } from '../engines';
import { startSummary } from './common';
import { Notifications, InstallPwa } from './Notifications';
import type { MainView } from '../App';
import { ConnectionCheck } from '../ConnectionCheck';
import { SharedKeys } from '../SharedKeys';

const AppearanceSettings = lazy(() => import('../AppearanceSettings').then((m) => ({ default: m.AppearanceSettings })));

const settingsLinks = [
  ['owner', 'Your preferences'], ['network-settings', 'Agent defaults'],
  ['dashboard', 'Dashboard'], ['usage', 'Usage & cost'],
  ['devices', 'Devices'], ['guests', 'Guest access'],
  ['tools', 'Tools'], ['schedules', 'Schedules'],
  ['links', 'Spins'], ['updates', 'Updates'],
] as const;

export function SettingsView({ client, envs, onHeader, headerLabel, onBack, onVoice, onOpen, onUnpair }: {
  client: Client; envs: Environment[]; onBack: () => void; onVoice: (envIds: string[]) => void;
  onHeader: () => void; headerLabel: string; onOpen: (v: MainView) => void; onUnpair: () => void;
}) {
  return (
    <>
      <div className="bar">
        <button className="iconbtn back" aria-label="Back" onClick={onBack}><BackIcon /></button>
        <div className="titles"><h1>Settings</h1></div>
      </div>
      <div className="scroll"><div className="pad column settings-page">
        <nav className="rows settings-links" aria-label="Settings">
          {settingsLinks.map(([kind, label]) => (
            <button key={kind} className="row" onClick={() => onOpen({ kind })}>
              <span className="grow"><span className="rt">{label}</span></span>
              <span className="chev"><Icon name="forward" size={15} /></span>
            </button>
          ))}
        </nav>

        <div className="section">Appearance</div>
        <div className="rows">
          <Suspense fallback={<div className="row appearance"><span className="grow"><span className="rt">Appearance</span></span></div>}>
            <AppearanceSettings />
          </Suspense>
          <button className="row" onClick={reloadApp}>
            <img width={34} height={34} style={{ borderRadius: 8 }} alt=""
              src={document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')?.href || '/icon.svg'} />
            <span className="grow">
              <span className="rt">Refresh Helm logo</span>
              <span className="rm wrap">Reload Helm to check for the latest home screen icon.</span>
            </span>
          </button>
          <button className="row" onClick={onHeader}>
            <span className="grow"><span className="rt">Customize sidebar</span>
              <span className="rm" role="status">{headerLabel}</span></span>
            <span className="chev"><Icon name="forward" size={15} /></span>
          </button>
        </div>

        <div className="rows settings-tools">
          <Notifications client={client} />
          <InstallPwa />
          <SharedKeys client={client} envs={envs} />
          <details>
            <summary>Speech input</summary>
            <DictationKey client={client} envs={envs} onSaved={onVoice} />
          </details>
          <details>
            <summary>Connection details</summary>
            <ConnectionCheck client={client} envs={envs} />
            <div className="note">
              <p>App address: {location.origin}</p>
              <p>App version: {document.querySelector<HTMLScriptElement>('script[type="module"]')?.src.split('/').at(-1) ?? 'development'}</p>
              <p>Helm home: {client.relay}</p>
              <p>Connection: {client.connected ? 'connected' : 'reconnecting'}</p>
              {client.lastError && <p>{errorMessage(client.lastError)}</p>}
              {envs.map(env => {
                const direct = client.directStatus(env.id);
                return direct.state === 'not requested' ? null : <p key={env.id}>
                  {env.name}: direct link {direct.state}.{direct.reason ? ` ${direct.reason}` : ''}
                </p>;
              })}
            </div>
          </details>
        </div>
        <button className="row destructive" onClick={onUnpair}>
          <span className="rt">Sign out this device</span>
        </button>
      </div></div>
    </>
  );
}

/**
 * Every machine's links in one place. They live on the machine that serves
 * them, so this is each machine's own list, one after another - the same
 * list its own settings show.
 */
export function LinksView({ client, envs, onBack }: { client: Client; envs: Environment[]; onBack: () => void }) {
  return (
    <>
      <div className="bar">
        <button className="iconbtn back" aria-label="Back" onClick={onBack}><BackIcon /></button>
        <div className="titles"><h1>Spins</h1><span className="sub">all machines</span></div>
      </div>
      <div className="scroll"><div className="pad column">
        <p className="note">
          Spins are public links. They expire after 3 hours unless you keep them. Private links open only on your devices.
        </p>
        {envs.map((env) => (
          <div key={env.id}>
            <div className="section">{env.name}</div>
            <PublicLinks client={client} env={env} />
          </div>
        ))}
      </div></div>
    </>
  );
}

/** One place to inspect every machine's account defaults. */
export function NetworkSettings({ client, envs, onBack, onOpen }: {
  client: Client; envs: Environment[]; onBack: () => void; onOpen: (envId: string, account: Account) => void;
}) {
  const [choices, setChoices] = useState<Record<string, LoginChoice[]>>({});
  const [accounts, setAccounts] = useState<Record<string, Account[]>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  // A saved row can hold old defaults: it opens only after the machine answers.
  const [fresh, setFresh] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const stops = envs.filter((e) => e.online).map((env) => watchAccounts(client, env.id, (r, answered) => {
      if (answered) {
        setFresh(all => ({ ...all, [env.id]: true }));
        setErrors(({ [env.id]: _, ...rest }) => rest);
        setChoices(all => ({ ...all, [env.id]: r.codexSignIns ?? [] }));
      }
      setAccounts(all => answered || !all[env.id] ? { ...all, [env.id]: accountsFrom(r.profiles) } : all);
    }, (message) => setErrors((all) => ({ ...all, [env.id]: message })), env.name));
    return () => { for (const stop of stops) stop(); };
  }, [client, envs.map((e) => `${e.id}:${e.online}`).join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <div className="bar">
        <button className="iconbtn back" aria-label="Back" onClick={onBack}><BackIcon /></button>
        <div className="titles"><h1>Agent defaults</h1><span className="sub">all machines</span></div>
      </div>
      <div className="scroll"><div className="pad column">
        {envs.map((env) => {
          const list = accounts[env.id];
          return (
            <div key={env.id}>
              <div className="section">{env.name}</div>
              <CodexLogin client={client} env={env} choices={choices[env.id] ?? []} onReady={r => {
                setChoices(all => ({ ...all, [env.id]: r.codexSignIns ?? [] }));
                setAccounts(all => ({ ...all, [env.id]: accountsFrom(r.profiles) }));
              }} />
              <div className="rows">
                {!env.online ? (
                  <div className="empty quiet">offline</div>
                ) : !list || (!list.length && !fresh[env.id]) ? (
                  !errors[env.id] && <div className="empty quiet">Finding agents…</div>
                ) : list.length === 0 && !choices[env.id]?.length ? (
                  <div className="empty quiet">Helm found no supported agent programs.</div>
                ) : list.map((a) => (
                  <button key={a.key} className="row tall" disabled={!fresh[env.id]} onClick={() => onOpen(env.id, a)}>
                    <EngineMark engine={engineOf(a.engine).cls} />
                    <span className="grow">
                      <span className="rt">{engineOf(a.engine).label} <span className="dim">· {a.account}</span></span>
                      <span className="rm">{startSummary(a)}</span>
                    </span>
                    <span className="chev"><Icon name="forward" size={15} /></span>
                  </button>
                ))}
                {env.online && errors[env.id] && <div className="empty quiet">{errors[env.id]}</div>}
              </div>
            </div>
          );
        })}
      </div></div>
    </>
  );
}
