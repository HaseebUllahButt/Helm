import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { M } from '@helm/protocol';
import { beginTransferActivity } from '@helm/protocol/transfer-activity';
import { HELM_DIR, expand } from './paths.js';
import { createCodeSnapshot, sealCodeSnapshot, signHandoffDigest, verifyHandoffSignature,
  openCodeSnapshot, openTaskPrompt, materializeCode, openTaskDelta, codeKeyInfo } from './code-transfer.js';
import { taskCheckpoint } from './task-git.js';
import { snapshotBaseline, taskReturnDigest, applyReturnedSnapshot } from './task-return.js';
import { handoffRequestDigest } from './handoffs.js';
import { transferPreflight } from './transfer-check.js';
import { readThread } from './brain.js';
import { delegationMode } from './delegation.js';
import { bulkPlan, bulkWarnings, discardPlan, bulkMarker, writeMarkerDir, progressFrom } from './bulk-transfer.js';
import { runCopy } from './copy.js';
import { rmSync as removeTree } from 'node:fs';

const ID = /^[a-f0-9]{24}$/;
const tooBig = (error) => /exceeds \d+ (files|MB)|too large for a code handoff/.test(error.message);
const networkFailure = (error) => /offline|not connected|reach|ECONN|socket|timed out|timeout|closed/i.test(error.message);
const line = (value, max) => typeof value === 'string' && value.length > 0
  && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);

const FAILED_KEEP_MS = 15 * 60_000;

export class TaskTransfers {
  constructor({ network, sessions, rpc, enqueue, directory = join(HELM_DIR, 'outgoing-tasks'), copy = runCopy, sendEngine }) {
    Object.assign(this, { network, sessions, rpc, enqueue, directory, copy, sendEngine });
    this.inflight = new Map();
    // Big projects copy in the background; asking again with the same
    // handoff id reads how far the copy got instead of waiting on it.
    this.copying = new Map();
    this.returning = new Map();
    // A failed copy is told to the app that polls it, then forgotten: its
    // failure stays in the saved record, and a later send resumes from there.
    this.failedKeepMs = FAILED_KEEP_MS;
  }

  async send(params, caller) {
    const net = this.network();
    if (!caller || net.revoked?.[caller] || !(caller === net.self || net.devices?.[caller])) {
      throw new Error('sending a task is for this machine or a paired device only');
    }
    if (!ID.test(params?.handoffId ?? '')) throw new Error('invalid handoff id');
    const target = net.machines?.[params.targetMachineId];
    if (!target || target.id === net.self || net.revoked?.[params.targetMachineId]) {
      throw new Error('send a task to another current machine in this network');
    }
    const intent = {
      targetMachineId: params.targetMachineId, folder: params.folder,
      targetFolder: params.targetFolder || null, sessionId: params.sessionId || null,
      profileId: params.profileId, model: params.model || null, mode: params.mode || null,
      prompt: params.prompt || '', includeEnv: params.includeEnv === true,
      returnToSource: params.returnToSource !== false,
      ...(params.keyPermit ? { keyPermit: params.keyPermit } : {}),
    };
    if (!line(intent.folder, 1024)) throw new Error('a task needs a source folder');
    if (!line(intent.profileId, 256)) throw new Error('choose an agent account on the target');
    if (intent.targetFolder !== null && !line(intent.targetFolder, 1024)) throw new Error('invalid destination folder');
    for (const name of ['sessionId', 'model', 'mode']) {
      if (intent[name] !== null && !line(intent[name], 256)) throw new Error(`invalid task ${name}`);
    }
    if (typeof intent.prompt !== 'string' || intent.prompt.length > 32_000 || (!intent.prompt.trim() && !intent.sessionId)) throw new Error('a new task needs a prompt of at most 32000 characters');
    const fingerprint = createHash('sha256').update(JSON.stringify(intent)).digest('hex');
    const copying = this.copying.get(params.handoffId);
    if (copying) {
      if (copying.fingerprint !== fingerprint) throw new Error('task retry does not match its original request');
      if (copying.error) { this.copying.delete(params.handoffId); throw copying.error; }
      return { sent: true, status: 'copying', handoffId: params.handoffId, targetMachineId: target.id,
        targetName: target.name, progress: { ...copying.progress }, preflight: copying.preflight };
    }
    const running = this.inflight.get(params.handoffId);
    if (running) {
      if (running.fingerprint !== fingerprint) throw new Error('task retry does not match its original request');
      return running.work;
    }
    const endActivity = beginTransferActivity();
    const work = this.#send(net, target, params, intent, fingerprint)
      .finally(() => { endActivity(); this.inflight.delete(params.handoffId); });
    this.inflight.set(params.handoffId, { fingerprint, work });
    return work;
  }

  #save(id, record) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = join(this.directory, `${id}.json`);
    const temp = `${file}.tmp`;
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
    renameSync(temp, file);
  }

  async #send(net, target, params, intent, fingerprint) {
    const file = join(this.directory, `${params.handoffId}.json`);
    let record = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    if (record && record.fingerprint !== fingerprint) {
      const { returnToSource, ...legacyIntent } = intent;
      const legacyFingerprint = createHash('sha256').update(JSON.stringify(legacyIntent)).digest('hex');
      if (record.request?.returnToSource !== undefined || record.fingerprint !== legacyFingerprint) {
        throw new Error('task retry does not match its original request');
      }
    }
    if (record?.result?.status === 'running') return record.result;
    if (record?.bulk && !record.request) return this.#startBulk(net, target, params, intent, fingerprint, record);
    if (!record) {
      if (!target.codePubkey) throw new Error('the target needs a code-transfer key; restart Helm there');
      let agents;
      try { ({ agents } = await this.rpc(target.id, M.AGENT_LIST, { models: false })); }
      catch (error) { throw new Error(`Cannot check agent accounts on ${target.name}: ${error.message}`); }
      const account = agents.find((agent) => agent.id === intent.profileId && agent.available);
      if (!account) throw new Error(`Agent account "${intent.profileId}" is unavailable on ${target.name}; choose a signed-in account there`);
      let source = intent.sessionId ? this.sessions.get(intent.sessionId) : null;
      if (source && (source.cwd !== intent.folder || source.external || source.engine === 'shell')) {
        throw new Error('only a managed agent task in this project can be continued');
      }
      const mode = delegationMode(account.engine, source?.mode, intent.mode,
        account.defaultMode, source?.engine ?? account.engine);
      if (this.sendEngine) return this.#startBulk(net, target, params, intent, fingerprint, null, { account, source, mode });
      let snapshot;
      try { snapshot = createCodeSnapshot(intent.folder, { includeEnv: intent.includeEnv }); } catch (error) {
        if (!tooBig(error)) throw error;
        return this.#startBulk(net, target, params, intent, fingerprint, null, { account, source, mode });
      }
      let preflight = transferPreflight(snapshot);
      if (preflight.requiresAcknowledgement && params.allowSkipped !== true) {
        return { sent: false, requiresAcknowledgement: true, preflight };
      }
      const history = source ? await this.sessions.history(source.id, { tail: 500, limit: 500 }) : null;
      if (source) {
        await this.sessions.interrupt(source.id);
        const deadline = Date.now() + 30_000;
        while (['starting', 'working', 'blocked'].includes(this.sessions.get(source.id).status)) {
          if (Date.now() >= deadline) throw new Error('the source task has not stopped yet; wait and retry the handoff');
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        snapshot = createCodeSnapshot(intent.folder, { includeEnv: intent.includeEnv });
        preflight = transferPreflight(snapshot);
        if (preflight.requiresAcknowledgement && params.allowSkipped !== true) {
          return { sent: false, requiresAcknowledgement: true, preflight };
        }
      }
      const context = history ? readThread(history.events, { limit: 80 }).join('\n').slice(-24_000) : '';
      const folder = intent.targetFolder || `~/.helm/workspaces/${snapshot.rootName}-${params.handoffId.slice(0, 8)}`;
      const request = {
        handoffId: params.handoffId, sourceMachineId: net.self, targetMachineId: target.id,
        folder, snapshotDigest: snapshot.digest,
        envelope: sealCodeSnapshot(snapshot, target.codePubkey, params.handoffId),
        profileId: intent.profileId, model: intent.model || undefined, mode,
        ...(intent.keyPermit ? { keyPermit: intent.keyPermit } : {}),
        restoreGit: false,
        returnToSource: intent.returnToSource, includeEnv: intent.includeEnv,
        title: (source?.title || intent.prompt.trim().split('\n')[0]).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120),
        prompt: [
          `Continue this task on ${target.name ?? target.id} in the current working directory.`,
          intent.prompt.trim() || 'Continue the existing task using the conversation context below.',
          `The project files were copied directly from ${net.machines[net.self]?.name ?? net.self}. No GitHub checkout or fetch is needed.`,
          `Project .env files were ${intent.includeEnv ? 'included where present' : 'excluded'}. Use this machine's agent login. Machine-wide environment variables, credentials, running processes, dependencies and virtual environments were not copied.`,
          `Source runtime: ${process.platform}/${process.arch}, Node ${process.version}. Inspect project instructions, runtime version files, manifests and lockfiles; recreate the required dependencies and environment on this machine before continuing. Preserve the selected permission restrictions. Report missing credentials or runtimes instead of inventing them. Never print secret values.`,
          preflight.skipped ? `Omitted files and setup warnings: ${JSON.stringify(preflight.warnings).slice(0, 6000)}` : '',
          context ? `Conversation context (a bounded transcript, not a live process):\n${context}` : '',
        ].filter(Boolean).join('\n\n'),
      };
      if (source) request.parent = {
        handoffId: params.handoffId, machineId: net.self, sessionId: source.id,
        sourceFolder: intent.folder, digest: snapshot.digest,
      };
      request.promptEnvelope = sealCodeSnapshot({ type: 'task-prompt', prompt: request.prompt }, target.codePubkey, params.handoffId);
      request.prompt = 'Continue the encrypted task using its transferred project.';
      request.requestDigest = handoffRequestDigest(request);
      request.sourceSignature = signHandoffDigest(request.requestDigest);
      record = { fingerprint, intent, request, preflight, resumeSend: true, deliveryAttempted: false,
        sourceFolder: resolve(expand(intent.folder)), baseline: snapshotBaseline(snapshot),
        checkpoint: intent.returnToSource ? taskCheckpoint(join(this.directory, `${params.handoffId}.git-checkpoints`), snapshot) : null,
        baselineEnvelope: intent.returnToSource ? sealCodeSnapshot(snapshot, codeKeyInfo().codePubkey, params.handoffId) : null };
      this.#save(params.handoffId, record);
    }
    return this.#deliver(target, params, record);
  }

  async #deliver(target, params, record) {
    const sourceSession = record.request.parent?.sessionId;
    const report = (status, error) => {
      if (sourceSession && record.request.returnToSource) this.sessions.setTaskTransfer?.(sourceSession, {
        handoffId: params.handoffId, role: 'source', status, machineId: target.id, machineName: target.name,
        ...(error ? { error } : {}),
      });
    };
    report('sending');
    // A restart after this point cannot safely call accept again. The
    // receiver can treat an explicit retry as permission to restart a failed task.
    record.deliveryAttempted = true;
    this.#save(params.handoffId, record);
    let receipt;
    let route = 'relay';
    try {
      receipt = await this.rpc(target.id, M.HANDOFF_ACCEPT, record.request, {
        timeout: 240_000, direct: true, onRoute: (value) => { route = value; },
      });
    } catch (error) {
      if (error.rpc || !networkFailure(error)) {
        record.resumeSend = false;
        record.sendError = String(error.message).slice(0, 500);
        record.result = { sent: false, status: 'failed', handoffId: params.handoffId, targetMachineId: target.id,
          targetName: target.name, preflight: record.preflight, error: record.sendError };
        this.#save(params.handoffId, record);
        report('failed', record.sendError);
        throw error;
      }
      await this.enqueue(target.id, record.request);
      record.result = { sent: true, status: 'queued', handoffId: params.handoffId,
        targetMachineId: target.id, targetName: target.name, preflight: record.preflight };
      record.resumeSend = true;
      this.#save(params.handoffId, record);
      report('queued');
      return record.result;
    }
    return this.#accepted(target, params.handoffId, record, receipt, route);
  }

  #accepted(target, handoffId, record, receipt, route) {
    const result = {
      sent: true, status: 'running', handoffId, route,
      targetMachineId: target.id, targetName: target.name, preflight: record.preflight, receipt,
    };
    if (record.request.parent) {
      try {
        this.sessions.linkChild(record.request.parent.sessionId, {
          handoffId, machineId: target.id, sessionId: receipt.sessionId,
          folder: receipt.folder, digest: receipt.digest, title: record.request.title,
        });
      } catch (error) { result.warning = `The task is running, but its source link could not be saved: ${error.message}`; }
    }
    record.result = result;
    record.resumeSend = false;
    delete record.sendError;
    this.#save(handoffId, record);
    if (record.request.parent?.sessionId && record.request.returnToSource) this.sessions.setTaskTransfer?.(record.request.parent.sessionId, {
      handoffId, role: 'source', status: 'running', machineId: target.id, machineName: target.name,
    });
    else if (record.request.parent?.sessionId || record.bulk?.sourceId) {
      let source;
      try { source = this.sessions.get(record.request.parent?.sessionId ?? record.bulk.sourceId); } catch { /* source was removed */ }
      if (source?.taskTransfer?.handoffId === handoffId) this.sessions.setTaskTransfer?.(source.id, null);
    }
    return result;
  }

  /**
   * A project over the sealed-snapshot cap: copy it with rsync over the
   * signed copy tunnel, in the background, then hand off the task alone.
   * Returns at once with status 'copying'; the caller asks again with the
   * same handoff id to follow progress, and gets the running task's receipt
   * once it has started. A failed copy keeps its record, and asking again
   * resumes it from rsync's partial state.
   */
  async #startBulk(net, target, params, intent, fingerprint, record, found = {}) {
    let { account, source, mode } = found;
    if (!record && this.sendEngine) {
      const history = source ? await this.sessions.history(source.id, { tail: 500, limit: 500 }) : null;
      record = { fingerprint, intent, resumeSend: true, bulk: { phase: 'copying', folder: intent.targetFolder || null,
        account: { engine: account.engine }, mode, sourceId: source?.id ?? null, rootName: basename(resolve(expand(intent.folder))), engine: true },
        context: history ? readThread(history.events, { limit: 80 }).join('\n').slice(-24_000) : '',
        preflight: { files: null, bytes: null, envFiles: [], skipped: 0, skippedEntries: [], omittedEntries: 0, requiresAcknowledgement: false, warnings: [] } };
      this.#save(params.handoffId, record);
    }
    if (!record) {
      const info = await this.rpc(target.id, M.ENV_INFO, {}, { timeout: 20_000 });
      if (!info?.home || info.precopiedHandoff !== true) {
        throw new Error(`${target.name ?? 'the target'} runs an older Helm that cannot take a project this big; update Helm there first`);
      }
      const plan = bulkPlan(intent.folder, { includeEnv: intent.includeEnv });
      discardPlan(plan);
      const wanted = intent.targetFolder?.trim();
      let folder;
      if (wanted) {
        folder = wanted === '~' ? info.home : wanted.startsWith('~/') ? `${info.home}/${wanted.slice(2)}` : wanted;
        if (!folder.startsWith('/')) throw new Error('the destination folder must start with / or ~/');
        if (await this.#occupied(target, folder)) throw new Error(`${folder} is not confirmed empty on ${target.name}; choose a new folder`);
      } else {
        folder = `${info.home}/${plan.rootName}`;
        if (await this.#occupied(target, folder)) {
          folder = `${folder}-${params.handoffId.slice(0, 8)}`;
          if (await this.#occupied(target, folder)) throw new Error(`${folder} is not confirmed empty on ${target.name}; choose a new folder`);
        }
      }
      const history = source ? await this.sessions.history(source.id, { tail: 500, limit: 500 }) : null;
      record = {
        fingerprint, intent, resumeSend: true,
        bulk: { folder, phase: 'copying', files: plan.files, bytes: plan.bytes, git: plan.git,
          account: { engine: account.engine }, mode, sourceId: source?.id ?? null, rootName: plan.rootName },
        context: history ? readThread(history.events, { limit: 80 }).join('\n').slice(-24_000) : '',
        preflight: { files: plan.files ?? 0, bytes: plan.bytes, envFiles: plan.envFiles, skipped: 0,
          skippedEntries: [], omittedEntries: 0, requiresAcknowledgement: false,
          warnings: bulkWarnings(plan, intent.includeEnv) },
      };
      this.#save(params.handoffId, record);
    }
    record.intent ??= intent;
    record.resumeSend = true;
    delete record.bulk.error;
    this.#save(params.handoffId, record);
    const job = { fingerprint, preflight: record.preflight, error: null,
      progress: { phase: 'copying', folder: record.bulk.folder, bytes: 0, total: record.bulk.bytes, percent: 0 } };
    this.copying.set(params.handoffId, job);
    const endActivity = beginTransferActivity();
    this.#bulk(net, target, params, intent, record, job)
      .then(() => { this.copying.delete(params.handoffId); })
      .catch((error) => {
        job.error = error;
        job.preflight = null;
        setTimeout(() => { if (this.copying.get(params.handoffId) === job) this.copying.delete(params.handoffId); }, this.failedKeepMs).unref?.();
        record.bulk.error = String(error.message).slice(0, 500);
        record.resumeSend = this.stopped || this.sendEngine?.stopping === true || networkFailure(error);
        if (record.bulk.sourceId) {
          try { this.sessions.setTaskTransfer?.(record.bulk.sourceId, { handoffId: params.handoffId, role: 'source', status: 'failed',
            machineId: target.id, machineName: target.name, error: record.bulk.error }); } catch { /* source was removed */ }
        }
        try { this.#save(params.handoffId, record); }
        catch (saveError) { console.error(`[helm] Could not save task transfer status: ${saveError.message}`); }
      })
      .finally(endActivity);
    return { sent: true, status: 'copying', handoffId: params.handoffId, targetMachineId: target.id,
      targetName: target.name, progress: { ...job.progress }, preflight: record.preflight };
  }

  async #occupied(target, folder) {
    try {
      const listing = await this.rpc(target.id, M.FS_LIST, { path: folder }, { timeout: 20_000 });
      // Older peers list only visible directories. Treat an existing folder
      // conservatively when they cannot count files; never guess it is empty.
      return !Number.isInteger(listing?.entryCount) || listing.entryCount !== 0;
    } catch (error) {
      if (/ENOENT|no such file or directory|no such folder/i.test(error.message)) return false;
      throw new Error(`Cannot check ${folder} on ${target.name}: ${error.message}`);
    }
  }

  async #bulk(net, target, params, intent, record, job) {
    const { bulk } = record;
    const source = bulk.sourceId ? this.sessions.get(bulk.sourceId) : null;
    if (source && bulk.phase === 'copying') {
      // The files must be final before they travel: pause the task here.
      job.progress.phase = 'pausing';
      await this.sessions.interrupt(source.id);
      const deadline = Date.now() + 30_000;
      while (['starting', 'working', 'blocked'].includes(this.sessions.get(source.id).status)) {
        if (Date.now() >= deadline) throw new Error('the source task has not stopped yet; wait and retry the handoff');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (source && source.taskTransfer?.handoffId === params.handoffId) this.sessions.setTaskTransfer?.(source.id, {
      handoffId: params.handoffId, role: 'source', status: 'copying', machineId: target.id, machineName: target.name,
    });
    const quiet = { write() { return true; } };
    const progress = { write(chunk) {
      const p = progressFrom(chunk);
      if (p) Object.assign(job.progress, { bytes: p.bytes, percent: p.percent, rate: p.rate });
      return true;
    } };
    const plan = bulk.engine ? null : bulkPlan(intent.folder, { includeEnv: intent.includeEnv });
    let markerDir;
    try {
      if (bulk.phase === 'copying') {
        job.progress.phase = 'copying';
        if (bulk.engine) {
          if (!bulk.jobId) {
            // Return baselines are local state only; code always travels over SendEngine.
            if (intent.returnToSource) {
              try {
                const baseline = createCodeSnapshot(intent.folder, { includeEnv: intent.includeEnv, sentFolder: true });
                record.sourceFolder = resolve(expand(intent.folder)); record.baseline = snapshotBaseline(baseline);
                record.checkpoint = taskCheckpoint(join(this.directory, `${params.handoffId}.git-checkpoints`), baseline);
                record.baselineEnvelope = sealCodeSnapshot(baseline, codeKeyInfo().codePubkey, params.handoffId);
              } catch (error) { if (!tooBig(error)) throw error; record.preflight.warnings.push({ code: 'return-unavailable', message: 'Automatic return is unavailable for this project size; changes remain on the target.' }); }
            }
            const marker = bulkMarker({ handoffId: params.handoffId, sourceMachineId: net.self,
              plan: { rootName: bulk.rootName, files: null, bytes: null, git: existsSync(join(resolve(expand(intent.folder)), '.git')) ? {} : null } });
            bulk.markerDigest = marker.digest;
            const { job: send } = this.sendEngine.start({ path: intent.folder, targetMachineId: target.id,
              // An earlier task can still work in the folder it got. Each task
              // gets a new one unless the owner names a folder.
              destination: intent.targetFolder || undefined, fresh: !intent.targetFolder, includeEnv: intent.includeEnv,
              marker: { handoffId: params.handoffId, body: marker.body, git: marker.parent === '.git' } }, net.self);
            bulk.jobId = send.id; this.#save(params.handoffId, record);
          } else {
            const { job: send } = this.sendEngine.status({ jobId: bulk.jobId }, net.self);
            if (['failed', 'interrupted', 'cancelled'].includes(send.phase)) this.sendEngine.retry({ jobId: bulk.jobId }, net.self);
          }
          const timer = setInterval(() => {
            try {
              const { job: send } = this.sendEngine.status({ jobId: bulk.jobId }, net.self);
              job.progress = { phase: send.phase, folder: send.target.path, bytes: send.bytes.sent, total: send.bytes.total,
                files: send.files, rate: send.rate, eta: send.eta, jobId: send.id };
            } catch {
              // A removed machine or unreadable job must not throw from a
              // timer. The wait below still owns the copy's final result.
              clearInterval(timer);
            }
          }, 250); timer.unref?.();
          let send;
          try { send = await this.sendEngine.wait(bulk.jobId); } finally { clearInterval(timer); }
          if (send.conflict) throw new Error(`${target.name} can have newer work in this folder. Start the task again with a new folder.`);
          if (send.phase !== 'done') throw new Error(send.error || `Send ${send.phase}`);
          if (send.error) { record.preflight.warnings.push({ code: 'legacy-send', message: send.error + (record.baseline ? ' Automatic return is unavailable on this older target.' : '') }); record.baseline = null; }
          bulk.folder = send.target.path; bulk.files = send.files.total; bulk.bytes = send.bytes.total;
          record.preflight.files = send.files.total; record.preflight.bytes = send.bytes.total;
          Object.assign(bulk, { phase: 'copied', copiedAt: Date.now(), error: null }); this.#save(params.handoffId, record);
        } else {
        await this.copy({ machine: target.id, source: plan.root, targetFolder: bulk.folder,
          filesFrom: plan.listFile, excludes: plan.excludes, retries: 5 },
        { network: net, stdout: progress, stderr: quiet });
        const marker = bulkMarker({ handoffId: params.handoffId, sourceMachineId: net.self, plan });
        markerDir = writeMarkerDir(params.handoffId, marker);
        await this.copy({ machine: target.id, source: markerDir, targetFolder: `${bulk.folder}/${marker.parent}`, retries: 5 },
          { network: net, stdout: quiet, stderr: quiet });
        Object.assign(bulk, { phase: 'copied', markerDigest: marker.digest, copiedAt: Date.now(), error: null });
        this.#save(params.handoffId, record);
        }
      }
    } finally {
      discardPlan(plan);
      if (markerDir) removeTree(markerDir, { recursive: true, force: true });
    }
    job.progress = { ...job.progress, phase: 'starting', percent: 100 };
    const from = net.machines[net.self]?.name ?? net.self;
    const request = {
      handoffId: params.handoffId, sourceMachineId: net.self, targetMachineId: target.id,
      folder: bulk.folder, snapshotDigest: bulk.markerDigest,
      envelope: sealCodeSnapshot({ type: 'precopied', handoffId: params.handoffId }, target.codePubkey, params.handoffId),
      profileId: intent.profileId, model: intent.model || undefined, mode: bulk.mode,
      ...(intent.keyPermit ? { keyPermit: intent.keyPermit } : {}),
      restoreGit: false, precopied: true,
      // A baseline of hundreds of megabytes cannot ride back the way small
      // tasks do; the work stays on the target, in git, for the owner to pull.
      returnToSource: bulk.engine ? !!record.baseline : false, includeEnv: intent.includeEnv,
      title: (source?.title || intent.prompt.trim().split('\n')[0] || bulk.rootName).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120),
      prompt: [
        `Continue this task on ${target.name ?? target.id} in the current working directory (${bulk.folder}).`,
        intent.prompt.trim() || 'Continue the existing task using the conversation context below.',
        bulk.git
          ? `The project was copied from ${from} with its whole git folder: every branch, the history, and uncommitted and untracked work${bulk.git.branch ? ` (checked out: ${bulk.git.branch})` : ''}. Files git ignores (build output, caches, imported assets) were not copied - rebuild or regenerate them here.`
          : `The project folder was copied from ${from}, without dependency and cache folders.`,
        `Project .env files were ${intent.includeEnv ? 'included where present' : 'excluded'}. Use this machine's agent login. Machine-wide environment variables, credentials, running processes and installed tools were not copied.`,
        `Source runtime: ${process.platform}/${process.arch}, Node ${process.version}. Inspect project instructions and manifests; install what this machine is missing before continuing. Report missing credentials or runtimes instead of inventing them. Never print secret values.`,
        'You may start helpers on this machine with `helm delegate <account> --model <id> --wait --json -- "<task>"` (see `helm agents --json` for accounts and models); they show under this thread in Helm. Give each helper its folder explicitly.',
        record.context ? `Conversation context (a bounded transcript, not a live process):\n${record.context}` : '',
      ].filter(Boolean).join('\n\n'),
    };
    if (source) request.parent = {
      handoffId: params.handoffId, machineId: net.self, sessionId: source.id,
      sourceFolder: intent.folder, digest: bulk.markerDigest,
    };
    request.promptEnvelope = sealCodeSnapshot({ type: 'task-prompt', prompt: request.prompt }, target.codePubkey, params.handoffId);
    request.prompt = 'Continue the encrypted task using its transferred project.';
    request.requestDigest = handoffRequestDigest(request);
    request.sourceSignature = signHandoffDigest(request.requestDigest);
    record.request = request;
    record.deliveryAttempted = false;
    this.#save(params.handoffId, record);
    return this.#deliver(target, params, record);
  }

  start() {
    this.timer = setInterval(() => { void this.reconcile(); }, 30_000);
    this.timer.unref?.();
    this.initial = setTimeout(() => { void this.reconcile(); }, 3000);
    this.initial.unref?.();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.initial);
  }

  async reconcile() {
    if (this.scanning || this.stopped) return;
    this.scanning = true;
    try {
      const files = existsSync(this.directory) ? readdirSync(this.directory) : [];
      await Promise.allSettled(files.filter(file => /^[a-f0-9]{24}\.json$/.test(file)).map(async file => {
        if (this.stopped) return;
        const id = file.slice(0, -5);
        if (this.inflight.has(id)) return;
        const record = JSON.parse(readFileSync(join(this.directory, file), 'utf8'));
        if (record.intent && record.resumeSend !== false && record.result?.status !== 'running') {
          const sourceId = record.bulk?.sourceId ?? record.request?.parent?.sessionId;
          let source;
          try { source = sourceId ? this.sessions.get(sourceId) : null; } catch { /* A deleted source cannot be interrupted. */ }
          if (!record.request && ['starting', 'working', 'blocked'].includes(source?.status)) {
            if (source.taskTransfer?.handoffId !== id || source.taskTransfer?.status !== 'waiting-to-send') this.sessions.setTaskTransfer?.(sourceId, {
              handoffId: id, role: 'source', status: 'waiting-to-send', machineId: record.intent.targetMachineId,
              machineName: this.network().machines[record.intent.targetMachineId]?.name,
            });
            return;
          }
          if (record.request && record.deliveryAttempted !== false) {
            // The hub or target may already have run it. Read a receipt;
            // only an owner retry can authorize a new prompt attempt.
            const target = this.network().machines[record.request.targetMachineId];
            if (target && !this.network().revoked?.[target.id]) {
              let receipt;
              try { receipt = await this.rpc(target.id, M.HANDOFF_STATUS, { handoffId: id }, { direct: true, timeout: 5000 }); }
              catch { /* A missing receipt cannot authorize another send. */ }
              if (receipt?.status === 'running') this.#accepted(target, id, record, receipt, record.result?.route ?? 'relay');
              else if (receipt?.status === 'failed') {
                record.resumeSend = false;
                record.sendError = receipt.error || 'The target could not start this task.';
                record.result = { sent: false, status: 'failed', handoffId: id, targetMachineId: target.id,
                  targetName: target.name, preflight: record.preflight, error: record.sendError };
                this.#save(id, record);
                const sourceId = record.request.parent?.sessionId;
                if (sourceId) this.sessions.setTaskTransfer?.(sourceId, { handoffId: id, role: 'source', status: 'failed',
                  machineId: target.id, machineName: target.name, error: record.sendError });
              }
            }
          } else await this.send({ ...record.intent, handoffId: id, allowSkipped: true }, this.network().self);
        }
        await this.collect(id);
      }));
    } catch {} finally { this.scanning = false; }
  }

  status(params, caller) {
    const net = this.network();
    if (!caller || net.revoked?.[caller] || !(caller === net.self || net.devices?.[caller])) throw new Error('task status is for this machine or a paired device only');
    if (!ID.test(params?.handoffId ?? '')) throw new Error('invalid handoff id');
    const record = JSON.parse(readFileSync(join(this.directory, `${params.handoffId}.json`), 'utf8'));
    return { handoffId: params.handoffId, returnToSource: record.request?.returnToSource === true,
      send: record.result,
      return: record.return ?? { status: 'waiting', error: record.returnError } };
  }

  async retryReturn(params, caller) {
    const status = this.status(params, caller);
    if (params.keepLocal !== undefined) {
      if (!Array.isArray(params.keepLocal) || params.keepLocal.some((path) => !status.return.conflicts?.includes(path))) throw new Error('only reported conflicts can keep the local version');
      const file = join(this.directory, `${params.handoffId}.json`);
      const record = JSON.parse(readFileSync(file, 'utf8'));
      record.keepLocal = [...new Set([...(record.keepLocal ?? []), ...params.keepLocal])];
      this.#save(params.handoffId, record);
    }
    await this.collect(params.handoffId, true);
    return this.status(params, caller);
  }

  async collect(id, retry = false) {
    if (!ID.test(id)) throw new Error('invalid handoff id');
    if (this.returning.has(id)) return this.returning.get(id);
    const work = this.#collect(id, retry).finally(() => this.returning.delete(id));
    this.returning.set(id, work);
    return work;
  }

  async #collect(id, retry) {
    const file = join(this.directory, `${id}.json`);
    const record = JSON.parse(readFileSync(file, 'utf8'));
    if (!record.request?.returnToSource || !record.baseline) return;
    if (!retry && ['returned', 'conflict'].includes(record.return?.status) && record.return.acknowledged) return;
    const net = this.network();
    const targetId = record.request.targetMachineId;
    const target = net.machines[targetId];
    if (!target || net.revoked?.[targetId]) return;
    const sourceSessionId = record.request.parent?.sessionId;
    let sourceSession;
    try { sourceSession = sourceSessionId ? this.sessions.get(sourceSessionId) : null; } catch {}
    if (['starting', 'working', 'blocked'].includes(sourceSession?.status)) return;
    const endActivity = beginTransferActivity();
    try {
      if (!record.return || !['returned', 'conflict'].includes(record.return.status) || retry) {
        const response = record.returnPayload ?? await this.rpc(targetId, M.TASK_COLLECT, { handoffId: id }, { timeout: 120_000, direct: true });
        if (response.status !== 'complete') return;
        if (response.handoffId !== id || !ID.test(response.returnId ?? '')
            || response.sourceMachineId !== targetId || response.targetMachineId !== net.self
            || response.originalDigest !== record.request.snapshotDigest
            || response.baseCommit !== record.checkpoint
            || response.requestDigest !== taskReturnDigest(response)
            || !verifyHandoffSignature(target.codeSignPubkey, response.requestDigest, response.signature)) {
          throw new Error('the returned task did not verify against the destination identity');
        }
        const baseline = openCodeSnapshot(record.baselineEnvelope, id);
        const snapshot = openTaskDelta(response.envelope, response.returnId, baseline);
        if (snapshot.digest !== response.snapshotDigest) throw new Error('returned snapshot digest mismatch');
        const context = openTaskPrompt(response.promptEnvelope, response.returnId);
        record.returnPayload = response;
        this.#save(id, record);
        const envelope = sealCodeSnapshot(snapshot, codeKeyInfo().codePubkey, response.returnId);
        const receipt = await materializeCode(envelope, response.returnId, undefined, { expectedDigest: response.snapshotDigest });
        writeFileSync(join(receipt.folder, '.helm', 'result.md'), context, { mode: 0o600 });
        if (sourceSession && ['starting', 'working', 'blocked'].includes(this.sessions.get(sourceSessionId).status)) return;
        const applied = applyReturnedSnapshot(record.sourceFolder, record.baseline, snapshot, response.returnId, record.keepLocal);
        record.return = { ...applied, folder: receipt.folder, sourceFolder: record.sourceFolder,
          requestDigest: response.requestDigest, receivedAt: Date.now(), acknowledged: false };
        record.returnContext = record.keepLocal?.length
          ? `${context}\n\nThe user kept their original-machine edits for these conflicts: ${JSON.stringify(record.keepLocal)}. Preserve those choices.` : context;
        this.#save(id, record);
      }
      if (sourceSession) this.sessions.receiveTaskReturn?.(sourceSessionId, {
        handoffId: id, role: 'source', ...record.return,
        machineId: targetId, machineName: target.name, context: record.returnContext,
      });
      await this.rpc(targetId, M.TASK_RETURNED, { handoffId: id,
        status: record.return.status, requestDigest: record.return.requestDigest }, { timeout: 15_000 });
      record.return.acknowledged = true;
      this.#save(id, record);
    } catch (error) {
      if (!record.return) {
        record.returnError = String(error.message).slice(0, 500);
        this.#save(id, record);
      }
      throw error;
    } finally { endActivity(); }
  }
}
