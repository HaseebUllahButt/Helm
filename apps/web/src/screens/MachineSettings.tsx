import { CodexLogin } from '../CodexLogin';
import { type LoginChoice, watchAccounts } from '../accountsCache';
import { errorMessage } from '../errors';
import { useEffect, useState, type FormEvent } from 'react';
import { accountsFrom, type Account } from '../accounts';
import { OwnBrowser } from '../OwnBrowser';
import { AdminPassword } from '../AdminPassword';
import { ErrorBar } from '../ErrorBar';
import { Client, validMachineName, MACHINE_NAME_RULE, type Environment } from '../client';
import { bytes, useMachineStats } from '../machineStats';
import { Card, Choice, Empty, Fact, Fold, Group, Page, Row, Switch } from '../SettingsParts';
import { AccountRows } from './Settings';
import { upFor } from './Dashboard';

/** A test switch: agent receipts for new messages on this machine. */
function MessageDelivery({ client, env }: { client: Client; env: Environment }) {
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    setOn(null);
    setError('');
    if (env.online) client.rpc<{ on: boolean }>(env.id, 'session.delivery-setting').then(
      value => { if (current) setOn(value.on); },
      error => { if (current && error.code !== 'unknown_method' && !/^unknown method:/.test(error.message)) setError(errorMessage(error)); },
    );
    return () => { current = false; };
  }, [client, env.id, env.online]);

  async function change() {
    setError('');
    setBusy(true);
    try { setOn((await client.rpc<{ on: boolean }>(env.id, 'session.delivery-setting', { on: !on })).on); }
    catch (error) { setError(errorMessage(error)); }
    finally { setBusy(false); }
  }

  return <>
    {on !== null && <Row name="New message delivery (test)" control={<Switch label="New message delivery (test)" on={on} disabled={busy || !env.online} onChange={() => void change()} />} />}
    <ErrorBar text={error} onClose={() => setError('')} />
  </>;
}

/**
 * What a machine is called, changed from here.
 *
 * The name is not decoration: it is what the machine list, the brain, the
 * CLI (`helm brain laptop`) and `ssh laptop` all address it by, which is why
 * it is held to what an ssh Host alias can hold rather than quietly rewritten
 * into something ssh can reach and the app never shows.
 *
 * Only the machine itself may write its own name - every other copy of that
 * record loses - so this is an RPC to it, and it is off while it is offline
 * rather than queued into a change that would never land.
 */
function MachineName({ client, env, onRenamed }: {
  client: Client; env: Environment; onRenamed: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(env.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Renamed from another phone, or by the machine itself: the field follows
  // what the machine says it is called rather than arguing with it.
  useEffect(() => { setName(env.name); }, [env.name]);

  const next = name.trim();
  const changed = next !== env.name;
  const ok = validMachineName(next);
  const close = () => { setOpen(false); setName(env.name); setError(''); };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!changed || !ok || !env.online) return;
    setBusy(true); setError('');
    try {
      const r = await client.renameMachine(env.id, next);
      setName(r.name);
      setOpen(false);
      // The machine list, the bar above and every other screen holding this
      // machine's name read from one place; refresh it.
      onRenamed();
    } catch (err: any) {
      setError(errorMessage(err));
    } finally { setBusy(false); }
  };

  return <Row id="name" name="Name" value={env.name} open={open} disabled={!env.online} onClick={() => open ? close() : setOpen(true)}
    second={!validMachineName(env.name) && !open && `SSH cannot use this name. Use ${MACHINE_NAME_RULE}.`}>
    {open && <form className="set-form" onSubmit={save}>
      <input className="field" value={name} disabled={busy} autoFocus autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false}
        aria-label="Machine name" onChange={(e) => { setName(e.target.value); setError(''); }} />
      {changed && !ok && <p role="status">Use {MACHINE_NAME_RULE} for the name.</p>}
      <ErrorBar text={error} onClose={() => setError('')} />
      <div className="set-actions">
        <button type="button" className="set-btn" onClick={close}>Cancel</button>
        <button className="primary" disabled={busy || !changed || !ok}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </form>}
  </Row>;
}

/**
 * What a machine is for: pc or vm.
 *
 * Same authorship rule as the name above - the machine writes its own
 * record - so this is an RPC to it and it is off while offline. The choices
 * are deliberately only the two machine kinds: a controller is not a
 * third one and can never become one, which is why it appears nowhere here.
 * Becoming the vm claims an https address on the machine, and leaving it
 * stops advertising that address.
 */
function MachineKind({ client, env, onChanged }: {
  client: Client; env: Environment; onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pick = async (kind: 'pc' | 'vm') => {
    if (kind === env.kind || busy) return;
    setBusy(true); setError('');
    try {
      await client.setMachineKind(env.id, kind);
      // The machine list reads the roster record the machine just wrote.
      onChanged();
    } catch (e: any) {
      setError(errorMessage(e));
    } finally { setBusy(false); }
  };
  return <>
    <Row id="type" name="Type" help={<p>A server is always on. Other machines connect to it, and it gets an HTTPS address.</p>}
      control={<Choice label="Machine type" value={env.kind === 'vm' ? 'vm' : env.kind ? 'pc' : undefined} disabled={!env.online || busy} onChange={k => void pick(k)}
        options={[['pc', 'Computer'], ['vm', 'Server']]} />} />
    <ErrorBar text={error} onClose={() => setError('')} />
  </>;
}

function Details({ client, env }: { client: Client; env: Environment }) {
  const answer = useMachineStats(client, [env], 10_000)[env.id];
  const s = typeof answer === 'object' ? answer : null;
  const [copied, setCopied] = useState(false);
  const ssh = `ssh ${env.name}`;
  return <>
    {validMachineName(env.name) && <Fact name="Terminal"><code>{ssh}</code> <button className="set-text set-tight" onClick={() => {
      void navigator.clipboard?.writeText(ssh).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
    }}>{copied ? 'Copied' : 'Copy'}</button></Fact>}
    {s && <>
      <Fact name="Processor">{s.cpu.cores} cores</Fact>
      {s.load && <Fact name="Load, last minute">{s.load[0].toFixed(1)}</Fact>}
      {s.disk && <Fact name="Free disk space">{bytes(s.disk.free)} of {bytes(s.disk.total)}</Fact>}
      {s.uptime > 0 && <Fact name="On for">{upFor(s.uptime)}</Fact>}
    </>}
    <MessageDelivery key={env.id} client={client} env={env} />
  </>;
}

/** How many Spins this machine has; the list itself is one page for all machines. */
function SpinsRow({ client, env, onOpen }: { client: Client; env: Environment; onOpen: () => void }) {
  const [count, setCount] = useState<number>();
  useEffect(() => {
    if (env.online) client.rpc<{ shares: unknown[] }>(env.id, 'share.list').then(r => setCount(r.shares.length)).catch(() => { /* an older Helm has none */ });
  }, [client, env.id, env.online]);
  return <Row name="Spins" value={count === undefined ? undefined : count || 'None'} onClick={onOpen} />;
}

/**
 * Per-machine settings: what new chats of each account start with, then the
 * machine itself. The prefs live in the machine's ~/.helm/config.json and the
 * name lives in its roster record, so both follow the machine no matter which
 * device asks.
 */
export function EnvSettings({ client, env, onBack, onEdit, onRenamed, onSpins }: {
  client: Client; env: Environment; onBack: () => void; onEdit: (a: Account) => void;
  onRenamed: () => void; onSpins: () => void;
}) {
  const [logins, setLogins] = useState<LoginChoice[]>([]);
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  // A saved row can hold old defaults: it opens only after the machine answers.
  const [fresh, setFresh] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => watchAccounts(client, env.id, (r, answered) => {
    setFresh(answered);
    if (answered) setLogins(r.codexSignIns ?? []);
    setAccounts(accountsFrom(r.profiles));
  }, setError), [client, env.id]);

  return <Page title={env.name} onBack={onBack}>
    {!env.online && <Card><Row icon={<span className="mdot off" />} name="Offline" second="You can change this machine when it connects again." /></Card>}
    <Group title="Agent accounts" help={<p>Tap an account to choose what its new chats start with.</p>}>
      {accounts && <AccountRows accounts={accounts} ready={fresh} onOpen={onEdit} />}
      {env.online && (!accounts || (!accounts.length && !fresh)) && !error && <Empty>Finding agents…</Empty>}
      {fresh && accounts?.length === 0 && !logins.length && <Empty>Helm found no agent program here.</Empty>}
      {!env.online && !accounts?.length && <Empty>No accounts to show.</Empty>}
      <CodexLogin row key={env.id} client={client} env={env} choices={logins} onReady={r => {
        setLogins(r.codexSignIns ?? []); setAccounts(accountsFrom(r.profiles));
      }} />
    </Group>
    {env.online && <ErrorBar text={error} />}
    <Group title="This machine">
      <MachineName client={client} env={env} onRenamed={onRenamed} />
      <MachineKind client={client} env={env} onChanged={onRenamed} />
      <OwnBrowser client={client} env={env} />
      <AdminPassword client={client} env={env} />
    </Group>
    {env.online && <Group title="More" hidden>
      <SpinsRow client={client} env={env} onOpen={onSpins} />
      <Fold name="Details"><Details client={client} env={env} /></Fold>
    </Group>}
  </Page>;
}
