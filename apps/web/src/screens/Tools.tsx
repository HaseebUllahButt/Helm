import { useCallback, useEffect, useState } from 'react';
import { errorMessage } from '../errors';
import { ErrorBar } from '../ErrorBar';
import { Card, Empty, Group, Page, Row } from '../SettingsParts';
import { Offline } from './Settings';
import type { Client, Environment } from '../client';

interface Tool { name: string; argv: string[]; description?: string; cwd?: string }
interface Listed { tools: Tool[]; seen?: Record<string, { tools: Tool[]; at: number }>; at?: number }
type Row = { state: 'loading' } | { state: 'ready'; tools: Tool[] } | { state: 'older' } | { state: 'error'; message: string };

const commandText = (argv: string[]) => argv.map((w) => /^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`).join(' ');

/**
 * The tool registry (`helm tools`): named commands on each machine that
 * every agent can find and run. Agents add them through the command; here
 * the owner sees them all and removes the ones they no longer want. An
 * offline machine shows what another machine last heard from it.
 */
export function ToolsView({ client, envs, onBack }: { client: Client; envs: Environment[]; onBack: () => void }) {
  const [rows, setRows] = useState<Record<string, Row>>({});
  const [seen, setSeen] = useState<Record<string, { tools: Tool[]; at: number }>>({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  /** The command that brings a removed tool back. */
  const [undo, setUndo] = useState<{ tool: string; machine: string; command: string }>();
  const [copied, setCopied] = useState('');

  const load = useCallback((env: Environment) => {
    client.rpc<Listed>(env.id, 'tool.list', { seen: true })
      .then((r) => {
        setRows((all) => ({ ...all, [env.id]: { state: 'ready', tools: r.tools ?? [] } }));
        setSeen((all) => {
          const next = { ...all };
          for (const [id, entry] of Object.entries(r.seen ?? {})) if ((next[id]?.at ?? 0) < entry.at) next[id] = entry;
          return next;
        });
      })
      .catch((e) => setRows((all) => ({ ...all, [env.id]: /unknown method/i.test(e?.message ?? '')
        ? { state: 'older' } : { state: 'error', message: errorMessage(e, { machine: env.name }) } })));
  }, [client]);

  const key = envs.map((e) => `${e.id}:${e.online}`).join(',');
  useEffect(() => {
    for (const env of envs.filter((e) => e.online)) load(env);
  }, [key, load]); // eslint-disable-line react-hooks/exhaustive-deps

  const remove = async (env: Environment, tool: Tool) => {
    setBusy(`${env.id}/${tool.name}`); setError(''); setUndo(undefined);
    try {
      await client.rpc(env.id, 'tool.remove', { name: tool.name });
      const describe = tool.description ? ` --description ${commandText([tool.description])}` : '';
      setUndo({ tool: tool.name, machine: env.name, command: `helm tools add ${tool.name}${describe} -- ${commandText(tool.argv)}` });
      load(env);
    }
    catch (e) { setError(errorMessage(e, { machine: env.name })); }
    finally { setBusy(''); }
  };

  const copy = (text: string) => { void navigator.clipboard?.writeText(text).then(() => { setCopied(text); setTimeout(() => setCopied(''), 1500); }); };
  const toolsOf = (env: Environment) => { const row = rows[env.id]; return env.online ? row?.state === 'ready' ? row.tools : [] : seen[env.id]?.tools ?? []; };
  const having = envs.filter((env) => toolsOf(env).length);
  const online = envs.filter((env) => env.online);
  const none = online.filter((env) => { const row = rows[env.id]; return row?.state === 'ready' && !row.tools.length; });
  const older = online.filter((env) => rows[env.id]?.state === 'older');
  const add = 'helm tools add <name> -- <command>';
  return <Page title="Tools" onBack={onBack}>
    <Group title="Saved commands" bare help={<><p>A tool is a command that you save by name. Every agent can run it. To add one, run this on the machine:</p>
      <p className="set-copy"><code>{add}</code><button className="set-btn" onClick={() => copy(add)}>{copied === add ? 'Copied' : 'Copy'}</button></p></>}>
      {undo && <Card><Row name={`Helm removed ${undo.tool} from ${undo.machine}`} second={<>To add it again, run this there: <code>{undo.command}</code></>}
        control={<button className="set-btn" onClick={() => copy(undo.command)}>{copied === undo.command ? 'Copied' : 'Copy'}</button>}>
        <div className="set-actions"><button className="set-btn" onClick={() => setUndo(undefined)}>Close</button></div>
      </Row></Card>}
      {having.map((env) => <div className="set-stack" key={env.id}>
        {envs.length > 1 && <h3 className="set-sub">{env.name}{!env.online && ', offline'}</h3>}
        <Card>{toolsOf(env).map((t) => <Row key={t.name} name={t.name}
          second={<>{t.description && <span className="set-block">{t.description}</span>}<code>{commandText(t.argv)}</code></>}
          control={env.online && <button className="set-btn" disabled={!!busy} aria-label={`Remove ${t.name} from ${env.name}`}
            onClick={() => void remove(env, t)}>{busy === `${env.id}/${t.name}` ? 'Removing…' : 'Remove'}</button>} />)}</Card>
      </div>)}
      {!having.length && <Card><Empty>{online.some((env) => !rows[env.id]) ? 'Loading…' : 'No tools yet. Ask an agent to save one.'}</Empty></Card>}
    </Group>
    {having.length > 0 && none.length > 0 && <p className="set-note">No tools on {none.map((env) => env.name).join(', ')}</p>}
    {older.length > 0 && <p className="set-note">Update Helm on {older.map((env) => env.name).join(', ')} to use tools there.</p>}
    <ErrorBar text={error || online.map((env) => { const row = rows[env.id]; return row?.state === 'error' ? row.message : ''; }).find(Boolean)} onClose={error ? () => setError('') : undefined} />
    <Offline envs={envs.filter((env) => !having.includes(env))} />
  </Page>;
}
