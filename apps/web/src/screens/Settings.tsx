import { CodexLogin } from '../CodexLogin';
import { type LoginChoice, watchAccounts } from '../accountsCache';
import { useContext, useEffect, useRef, useState } from 'react';
import { accountsFrom, type Account } from '../accounts';
import { EngineMark } from '../EngineMark';
import { Icon } from '../Icon';
import { Client, type Environment } from '../client';
import { engineOf } from '../engines';
import { startSummary } from './common';
import { Notifications, InstallPwa } from './Notifications';
import { ThemeRow } from '../AppearanceSettings';
import { BesideList, Card, Empty, Group, Page, Row } from '../SettingsParts';
import { ErrorBar } from '../ErrorBar';
import { findSettings, PAGE_NAMES, SETTINGS_GROUPS, updateState, type Setting, type SettingsPlace } from '../settingsIndex';
import { waitingSince } from '../useNow';

interface ListProps {
  client: Client; envs: Environment[]; onOpen: (place: SettingsPlace, row?: string) => void; onUnpair: () => void;
  /** What the Helm brain still needs, in a few words. */
  brain?: string;
}

/** The front page of Settings, on a phone or in a narrow window. */
export function SettingsView({ onBack, ...list }: ListProps & { onBack: () => void }) {
  return <Page title="Settings" onBack={onBack} className="settings-page"><SettingsList {...list} /></Page>;
}

/** The same list on the left of a page, on a computer. */
export function SettingsNav({ onBack, here, ...list }: ListProps & { onBack: () => void; here: string }) {
  return <nav className="set-nav" aria-label="Settings">
    <div className="bar set-bar">
      <button className="iconbtn back" aria-label="Back" onClick={onBack}><Icon name="back" size={20} /></button>
      <div className="titles"><h1>Settings</h1></div>
    </div>
    <div className="scroll"><div className="set">
      <BesideList.Provider value><SettingsList {...list} here={here} /></BesideList.Provider>
    </div></div>
  </nav>;
}

function SettingsList({ client, envs, brain, onOpen, onUnpair, here }: ListProps & { here?: string }) {
  const beside = useContext(BesideList);
  const [query, setQuery] = useState('');
  const box = useRef<HTMLInputElement>(null);
  const found = findSettings(query);
  const open = (s: Setting) => { setQuery(''); onOpen(s.place, s.row); };
  const online = envs.filter(e => e.online).length;
  const update = updateState(envs);
  // Beside a page, the list says only what needs the owner.
  const values: Partial<Record<SettingsPlace, string>> = beside ? {
    brain, updates: update === 'Needs you' ? update : undefined, connection: client.connected ? undefined : 'Reconnecting',
  } : {
    brain, voice: envs.some(e => e.info.voice) ? 'On' : 'Off', machines: envs.length ? `${online} online` : undefined,
    updates: update, connection: client.connected ? 'Connected' : 'Reconnecting',
  };
  return <>
    <div className="set-search">
      <Icon name="search" size={17} />
      <input ref={box} type="search" aria-label="Search settings" placeholder="Search settings" value={query} onChange={e => setQuery(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Escape' && query) { e.stopPropagation(); setQuery(''); }
          else if (e.key === 'Enter' && found[0]) open(found[0]);
        }} />
    </div>
    {query.trim() ? <Card>
      {found.map(s => <Row key={`${s.place}:${s.name}`} name={s.name} value={s.row ? PAGE_NAMES[s.place] : s.place === 'brain' ? brain : undefined}
        disabled={s.place === 'brain' && brain === 'Needs a VM'} onClick={() => open(s)} />)}
      {!found.length && <Empty>No setting has these words.</Empty>}
    </Card> : <>
      {SETTINGS_GROUPS.map(([title, places]) => <Group key={title} title={title} hidden={title === 'Usage'}>
        {title === 'This device' && !beside && <ThemeRow />}
        {title === 'This device' && <Notifications client={client} />}
        {places.map(place => <div key={place} className={here === place ? 'set-row set-here' : undefined}>
          <Row name={PAGE_NAMES[place]} value={values[place]} disabled={place === 'brain' && brain === 'Needs a VM'} onClick={() => onOpen(place)} />
        </div>)}
        {title === 'This device' && <InstallPwa />}
      </Group>)}
      <Card><Row name="Sign out this device" quiet onClick={onUnpair} /></Card>
    </>}
  </>;
}

/** Every machine, and the way to its own settings. */
export function MachinesView({ envs, onBack, onOpen }: { envs: Environment[]; onBack: () => void; onOpen: (envId: string) => void }) {
  return <Page title="Machines" onBack={onBack}>
    <Card>
      {envs.map(env => <Row key={env.id} icon={<span className={`mdot ${env.online ? 'on' : 'off'}`} />} name={env.name}
        value={env.online ? 'Online' : env.lastSeen ? `Offline for ${waitingSince(env.lastSeen).replace('just now', '1m')}` : 'Offline'} onClick={() => onOpen(env.id)} />)}
      {!envs.length && <Empty>No machines yet. Run <code>helm add pc</code> on a computer in your network.</Empty>}
    </Card>
  </Page>;
}

/** The accounts of one machine; each opens what its new chats start with. */
export function AccountRows({ accounts, ready, onOpen }: { accounts: Account[]; ready: boolean; onOpen: (account: Account) => void }) {
  return <>{accounts.map(a => {
    // "default" says nothing when the tool has one account.
    const alone = a.account === 'default' && accounts.filter(b => b.engine === a.engine).length === 1;
    const value = startSummary(a);
    return <Row key={a.key} icon={<EngineMark engine={engineOf(a.engine).cls} />} disabled={!ready} onClick={() => onOpen(a)}
      name={<>{engineOf(a.engine).label}{!alone && <span className="dim"> {a.account}</span>}</>} value={value || undefined} />;
  })}</>;
}

/** What new chats start with, for every account on every machine. */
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

  return <Page title="Agent defaults" onBack={onBack}>
    {envs.filter(env => env.online).map(env => {
      const list = accounts[env.id];
      return <Group key={env.id} title={env.name}>
        {list && <AccountRows accounts={list} ready={!!fresh[env.id]} onOpen={a => onOpen(env.id, a)} />}
        {!errors[env.id] && (!list || (!list.length && !fresh[env.id])) && <Empty>Finding agents…</Empty>}
        {fresh[env.id] && !list?.length && !choices[env.id]?.length && <Empty>Helm found no agent program here.</Empty>}
        <CodexLogin row client={client} env={env} choices={choices[env.id] ?? []} onReady={r => {
          setChoices(all => ({ ...all, [env.id]: r.codexSignIns ?? [] }));
          setAccounts(all => ({ ...all, [env.id]: accountsFrom(r.profiles) }));
        }} />
        <ErrorBar text={errors[env.id]} />
      </Group>;
    })}
    <Offline envs={envs} />
  </Page>;
}

/** The machines that cannot answer now, in one card. */
export function Offline({ envs }: { envs: Environment[] }) {
  const off = envs.filter(e => !e.online);
  return off.length ? <Card>{off.map(e => <Row key={e.id} icon={<span className="mdot off" />} name={e.name} value="Offline" />)}</Card> : null;
}
