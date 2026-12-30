import { errorMessage } from '../errors';
import { useEffect, useState } from 'react';
import { accountsFrom, type Account } from '../accounts';
import { EngineMark } from '../EngineMark';
import { ErrorBar } from '../ErrorBar';
import { Icon } from '../Icon';
import { Client, type Environment, type Session, type ModelList } from '../client';
import { money } from '../format';
import { engineOf } from '../engines';
import { Card, Empty, Group, Page, Row } from '../SettingsParts';
import { shortPath } from './common';
import { followModelRefresh } from '../modelRefresh';

/**
 * What a machine's brain is made of.
 *
 * Two screens in one, because they are the same question asked at different
 * times. With no brain on this machine it asks which account should be one,
 * which happens once per machine. With a brain it is that brain's settings -
 * reached by the gear inside the conversation, never by tapping the machine's
 * row under brains, because tapping that should land you in the thread.
 *
 * Changing the model is the thing you might reasonably do; it is a live
 * change to the running session, the same as the chip in the composer.
 * Changing which account or engine the brain *is* means ending the thread and
 * everything it knows, so it is a separate, spelled-out action.
 */
export function BrainView({ client, env, brain, onBack, onStarted, onReplaced }: {
  client: Client; env: Environment; brain: Session | null;
  onBack: () => void;
  onStarted: (s: Session) => void;
  onReplaced: () => void;
}) {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [models, setModels] = useState<ModelList | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [replacing, setReplacing] = useState(false);
  const picking = !brain || replacing;

  useEffect(() => {
    if (!env.online || !picking) return;
    setAccounts(null); setError('');
    client.rpc(env.id, 'profile.list')
      .then((r: any) => setAccounts(accountsFrom(r.profiles)))
      .catch((e) => setError(errorMessage(e)));
  }, [client, env.id, env.online, picking]);

  // What this brain could think with. Asked of the live session, so the list
  // is what the running agent will actually accept.
  useEffect(() => {
    if (!brain || replacing || !env.online) return;
    setModels(null);
    const catalog = followModelRefresh<ModelList>(
      (settled) => client.rpc<ModelList>(env.id, 'model.list', {
        profileId: brain.profileId, id: brain.id, ...(settled ? { settled } : {}),
      }, 45_000),
      setModels, () => {},
    );
    return catalog.stop;
  }, [client, env.id, brain?.id, env.online, replacing]);

  const start = async (a: Account) => {
    setBusy(a.key); setError('');
    try {
      // Replacing means the old thread goes: two brains on one machine would
      // each hold half of what you had told it.
      if (brain && replacing) await client.rpc(env.id, 'session.kill', { id: brain.id }, 30_000);
      const r = await client.rpc<{ session: Session }>(env.id, 'brain.open', { profileId: a.profile.id }, 60_000);
      onStarted(r.session);
    } catch (e: any) { setError(errorMessage(e)); setBusy(''); }
  };

  const setModel = async (model: string) => {
    if (!brain) return;
    setBusy(model); setError('');
    try {
      await client.rpc(env.id, 'session.model', { id: brain.id, model }, 30_000);
      onReplaced();
    } catch (e: any) { setError(errorMessage(e)); }
    finally { setBusy(''); }
  };

  const label = (a: Account) => engineOf(a.engine).label;

  return (
    <Page title="Helm brain" sub={picking ? undefined : `${engineOf(brain!.engine).label} on ${env.name}`} onBack={onBack}>
      <ErrorBar text={error} onClose={() => setError('')} />
      {picking ? <>
        <Group title={replacing ? 'Select an account for the new brain' : 'Select an account to start it'}
          help={<p>The brain is one chat for all your machines. It knows your projects and works on any machine you name. It runs on {env.name}, so it works while your laptop sleeps.</p>}>
          {(accounts ?? []).map(a => <Row key={a.key} icon={<EngineMark engine={engineOf(a.engine).cls} />} disabled={!!busy} onClick={() => start(a)}
            name={<>{label(a)}{accounts!.filter(b => b.engine === a.engine).length > 1 && <span className="dim"> {a.account}</span>}</>}
            value={busy === a.key ? 'Starting…' : undefined} />)}
          {!env.online ? <Empty>{env.name} is offline.</Empty>
            : !accounts && !error ? <Empty>Loading accounts…</Empty>
            : accounts && !accounts.length && <Empty>{env.name} has no accounts. Install a coding tool there first.</Empty>}
        </Group>
        {replacing && <Card>
          <Row name="Keep this brain" plain onClick={() => setReplacing(false)} second="A new brain ends this chat. Its saved notes stay." />
        </Card>}
      </> : <>
        {(!models || models.models.length > 0) && <Group title="Model">
          {(models?.models ?? []).map(m => <Row key={m} plain name={models?.labels?.[m] ?? m} disabled={!!busy} onClick={() => setModel(m)}
            value={busy === m ? 'Changing…' : (brain!.model ?? models?.default) === m ? 'In use' : undefined} />)}
          {!models && <Empty>{env.online ? 'Loading models…' : `${env.name} is offline.`}</Empty>}
        </Group>}
        <Card>
          <Row name="Account" value={brain!.profileId} />
          <Row name="Folder" value={shortPath(brain!.cwd)} />
          {!!brain!.costUsd && <Row name="Cost" value={money(brain!.costUsd)} />}
        </Card>
        <Card><Row name="Start a different brain" danger onClick={() => setReplacing(true)} /></Card>
      </>}
    </Page>
  );
}
