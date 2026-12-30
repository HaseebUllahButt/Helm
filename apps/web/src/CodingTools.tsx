import { errorMessage } from './errors';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Client, Environment } from './client';
import { EngineMark } from './EngineMark';
import { ErrorBar } from './ErrorBar';
import { Row, Switch } from './SettingsParts';
import { waitingSince } from './useNow';

/**
 * The coding tools (Claude Code, Codex, ...) on one machine: which version
 * each has, whether it keeps itself current, and a button to update now.
 *
 * The machine does the work and decides what is safe to update. Tools that a
 * system package or another installer owns are only listed, with the reason.
 */

type Result = { at: number; ok: boolean; from?: string | null; to?: string | null; changed?: boolean; message?: string };
type Tool = {
  engine: string; label: string; version: string | null; latest?: string; outdated?: boolean;
  method: string; canUpdate: boolean; reason?: string; lastChecked: number; lastResult?: Result;
};
type Info = { auto: boolean; running: string[]; tools: Tool[] };

const ago = (ts: number, now: number) => {
  const w = waitingSince(ts, now);
  return w === 'just now' ? w : `${w} ago`;
};

/** What a tool says under its name: a failure or a waiting version. A tool that is up to date says nothing. */
export function toolNote(t: Tool, running: boolean, now: number): { text: string; bad?: boolean } | null {
  if (running) return { text: 'Updating…' };
  const r = t.lastResult;
  if (r && !r.ok) return { text: `The update failed ${ago(r.at, now)}.${r.message ? ` ${errorMessage(r.message)}` : ''}`, bad: true };
  return t.outdated && t.latest ? { text: `${t.latest} is available` } : null;
}

/** One machine's tools, as a row that opens. A failure opens it by itself. */
export function CodingTools({ client, env, alone }: { client: Client; env: Environment;
  /** The only machine: its tools show at once. */
  alone: boolean }) {
  const [open, setOpen] = useState<boolean>();
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const load = useCallback(async (refresh: boolean) => {
    try {
      const r = await client.rpc<Info>(env.id, 'cli.versions', { refresh }, 60_000);
      if (!alive.current) return null;
      // Read every 3 seconds during an update: the same answer draws nothing.
      setInfo((was) => was && JSON.stringify(was) === JSON.stringify(r) ? was : r); setError(''); setNow(Date.now());
      return r;
    } catch (e: any) {
      if (alive.current) setError(/unknown method|not supported/i.test(e.message)
        ? `${env.name} runs an older Helm version. Its tools will appear after the update.` : errorMessage(e, { machine: env.name }));
      return null;
    }
  }, [client, env.id, env.name]);

  useEffect(() => { void load(true); }, [load]);

  // While an update runs on the machine, keep looking until it has finished.
  const running = !!info?.running.length;
  useEffect(() => {
    if (!running) return;
    let reading = false;
    const t = setInterval(() => {
      if (reading || document.hidden) return;
      reading = true;
      void load(false).finally(() => { reading = false; });
    }, 3_000);
    return () => clearInterval(t);
  }, [running, load]);

  const updateNow = async () => {
    setStarting(true); setError('');
    try {
      await client.rpc(env.id, 'cli.update', {}, 30_000);
      await load(false);
    } catch (e: any) { setError(errorMessage(e)); }
    finally { setStarting(false); }
  };

  const setAuto = async (on: boolean) => {
    setInfo((i) => (i ? { ...i, auto: on } : i));
    try { await client.rpc(env.id, 'cli.autoUpdate', { on }, 15_000); }
    catch (e: any) { setError(errorMessage(e)); setInfo((i) => (i ? { ...i, auto: !on } : i)); }
  };

  const own = info?.tools.filter((t) => t.canUpdate) ?? [];
  const others = info?.tools.filter((t) => !t.canUpdate) ?? [];
  const failed = own.filter((t) => t.lastResult && !t.lastResult.ok).length;
  const waiting = own.filter((t) => t.outdated).length;
  const shown = open ?? (alone || failed > 0);
  const value = error && !info ? 'No answer' : !info ? 'Loading…' : !info.tools.length ? 'No tools' : running ? 'Updating…'
    : failed ? <span className="bad">{failed} failed</span> : waiting ? `${waiting} ${waiting === 1 ? 'update' : 'updates'}` : own.length ? 'Up to date' : undefined;

  return <Row name={env.name} value={value} open={shown} onClick={() => setOpen(!shown)}>
    {shown && <>
      {own.map((t) => {
        const note = toolNote(t, info!.running.includes(t.engine), now);
        return <Row key={t.engine} icon={<EngineMark engine={t.engine} />} name={t.label} value={t.version ?? 'Unknown version'}
          second={note && <span className={note.bad ? 'bad' : undefined}>{note.text}</span>} />;
      })}
      {others.length > 0 && <Row name={`Update ${others.length > 3 ? `${others.length} tools` : new Intl.ListFormat('en').format(others.map((t) => t.label))} yourself`}
        help={others.map((t) => <p key={t.engine}>{t.label}{t.version ? ` ${t.version}` : ''}: {t.reason ?? 'Helm does not know how it was installed.'}</p>)} />}
      {own.length > 0 && <Row name="Update automatically" control={<Switch label={`Update coding tools automatically on ${env.name}`} on={info!.auto} onChange={() => void setAuto(!info!.auto)} />} />}
      {own.length > 0 && <div className="set-actions set-last"><button className="set-btn" disabled={starting || running} onClick={updateNow}>{running ? 'Updating…' : 'Update now'}</button></div>}
      <ErrorBar text={error} onClose={() => setError('')} />
    </>}
  </Row>;
}
