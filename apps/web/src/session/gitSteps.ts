import { useEffect, useState } from 'react';
import type { Client, Environment } from '../client';
import { isSecretPath } from '@helm/protocol/secret-path';
import { errorMessage } from '../errors';
import type { GitFile, GitStatus } from './gitStatus';

/** What the machine knows about the next step (`git.steps`). An older Helm does not answer. */
export interface GitSteps {
  repo: boolean; branch: string | null; remote: string | null; github: boolean; base: string | null;
  /** The branch exists on the remote. */
  published: boolean;
  unpushed: number; behind: number;
  /** The commits a pull request would hold, newest first. */
  commits: string[];
  /** A merge, rebase, cherry-pick or revert that somebody must finish first. */
  unfinished: string | null;
}
export type StepId = 'commit' | 'push' | 'pr';
/** `why` says why the step is not possible now. */
export interface Step { id: StepId; label: string; why?: string }
export interface OpenPull { number: number; url: string | null; state: string }

export function useGitSteps(client: Client, env: Environment, cwd: string, status: GitStatus) {
  const [steps, setSteps] = useState<GitSteps | null | 'old'>(null);
  useEffect(() => {
    let live = true;
    if (env.online) client.rpc<GitSteps>(env.id, 'git.steps', { cwd }, 20_000)
      .then((value) => { if (live) setSteps(value?.repo ? value : 'old'); }).catch(() => { if (live) setSteps((now) => now ?? 'old'); });
    return () => { live = false; };
  }, [client, env.id, env.online, cwd, status]);
  return steps;
}

/** An older Helm: what the status and GitHub already say. */
export const olderSteps = (status: GitStatus, github: boolean): GitSteps => ({
  repo: true, branch: status.branch ?? null, remote: status.upstream || github ? 'origin' : null, github, base: 'main',
  published: !!status.upstream, unpushed: status.upstream ? status.ahead ?? 0 : 1, behind: status.behind ?? 0, commits: [], unfinished: null,
});

const many = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

/** Every step with the reason when it cannot run, and the one that comes next. */
export function gitPlan(status: GitStatus, steps: GitSteps, pull?: OpenPull | null): { next: StepId | null; steps: Step[]; rest: string } {
  const files = (status.files?.length ?? 0) + (status.more ?? 0);
  const conflicts = status.files?.filter((f) => f.conflict).length ?? 0;
  // A file that can hold passwords waits for the owner; it does not hold up the next step.
  const toCommit = (status.more ?? 0) > 0 || !!status.files?.some((f) => f.status !== '?' || !isSecretPath(f.path));
  const branch = steps.branch ?? status.branch;
  const open = pull?.state.toUpperCase() === 'OPEN' ? pull : null;
  const noBranch = branch ? undefined : 'This project is not on a branch. Select a branch first.';
  const behind = steps.behind ? `${steps.remote} has ${many(steps.behind, 'newer commit')} on this branch. Get ${steps.behind === 1 ? 'it' : 'them'} first.` : undefined;
  const commit = conflicts ? `${many(conflicts, 'file')} ${conflicts === 1 ? 'has' : 'have'} a conflict. Solve ${conflicts === 1 ? 'it' : 'them'} first.`
    : steps.unfinished ? `A ${steps.unfinished} is not finished. Finish it first.`
    : noBranch ?? (files ? undefined : 'No files changed.');
  const push = !status.head ? 'Make a commit first.' : noBranch
    ?? (!steps.remote ? 'This project has no remote, so there is no place to push to.'
      : behind ?? (steps.unpushed ? undefined : steps.published ? 'Every commit is pushed.' : 'There are no new commits to push.'));
  const pr = open ? `Pull request #${open.number} is open.`
    : !steps.github ? 'This project is not on GitHub.'
    : noBranch ?? (branch === steps.base || branch === 'main' || branch === 'master' ? `You are on ${branch}. A pull request needs its own branch.`
      : steps.published && !steps.unpushed && steps.base && !steps.commits.length ? `This branch has no commits that ${steps.base} does not have.`
      : steps.unpushed || !steps.published ? 'Push this branch first.' : behind);
  const list: Step[] = [
    { id: 'commit', label: 'Commit', why: commit },
    { id: 'push', label: push || steps.unpushed < 2 ? 'Push' : `Push ${steps.unpushed} commits`, why: push },
    { id: 'pr', label: 'Create pull request', why: pr },
  ];
  return {
    next: toCommit ? 'commit' : list.find((step) => !step.why)?.id ?? null, steps: list,
    rest: !branch ? 'No branch' : behind ? 'Remote is newer' : !status.head ? 'No commits' : !steps.remote ? 'All committed' : 'Up to date',
  };
}

/** A first line for the commit: the chat's name while no commit has it, else what happened to the files. */
export function commitWords(title: string, files: GitFile[], used: string[]): string {
  const name = title.trim().replace(/\s+/g, ' ').replace(/\.$/, '');
  if (name.length > 3 && name.length <= 72 && !/^(new|untitled)( chat)?$/i.test(name) && !used.includes(name)) return name;
  if (!files.length) return '';
  const base = (f: GitFile) => f.path.slice(f.path.lastIndexOf('/', f.path.length - 2) + 1);
  const all = (...kinds: GitFile['status'][]) => files.every((f) => kinds.includes(f.status));
  const verb = all('A', '?') ? 'Add' : all('D') ? 'Remove' : all('R') ? 'Rename' : 'Update';
  return `${verb} ${files.length === 2 ? `${base(files[0])} and ${base(files[1])}` : files.length === 1 ? base(files[0]) : `${base(files[0])} and ${files.length - 1} more files`}`;
}

/** The machine already says these in plain words, some with more than one line. */
export function stepProblem(e: any, env: Environment): string {
  if (e?.code === 'git_step' && e.message) return e.message;
  if (/not a GitHub checkout/i.test(e?.message ?? '')) return `The Helm on ${env.name} is older. It can commit only GitHub projects. Update it, then commit again.`;
  return errorMessage(e, { machine: env.name, fallback: 'Git did not finish this step. Look at the changes, then try again.' });
}
