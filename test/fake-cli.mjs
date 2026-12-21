#!/usr/bin/env node
// Replays a recorded CLI stream so driver tests run without the real CLI.
//
//   FAKE_FIXTURE=test/fixtures/claude/tool.ndjson FAKE_STDIN=/tmp/in node test/fake-cli.mjs claude ...
//
// Rules, so the pairing of requests and responses is real rather than
// scripted:
//   - every stdin line is appended to FAKE_STDIN
//   - claude: nothing is printed until the first user message arrives; a
//     recorded control_request pauses until a control_response for it is
//     read; a recorded control_response (the receipt for an interrupt)
//     waits for a control_request from the test and echoes its request_id
//   - codex, and the ACP CLIs (devin, opencode): a recorded response (id +
//     result) waits for the next request from the test and takes its id; a
//     recorded server request (id + method, like session/request_permission)
//     pauses until the test answers it; notifications flow freely
// `--version` prints a version that satisfies the driver.

import { readFileSync, appendFileSync } from 'node:fs';

const VERSIONS = { codex: 'codex-cli 0.154.0', devin: 'devin 3000.10.21', opencode: '1.18.26', agy: 'agy 1.2.12' };
const kind = process.argv[2];
if (process.argv.includes('--version')) {
  console.log(VERSIONS[kind] ?? '2.1.260 (Claude Code)');
  process.exit(0);
}

const lines = readFileSync(process.env.FAKE_FIXTURE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const stdinLog = process.env.FAKE_STDIN;
const liveThreads = new Map();
const pi = kind === 'pi' || kind === 'omp';
let stateReplies = pi ? lines.filter(m => m.type === 'response' && m.command === 'get_state').length : 0;
let piState = {}, held = false;
const out = (m) => {
  if (pi && m.command === 'get_state' && m.success) piState = { ...m.data };
  if (pi && (m.type === 'agent_start' || m.command === 'prompt' && m.success)) piState.isStreaming = true;
  if (pi && m.type === 'agent_settled') piState.isStreaming = false;
  if (kind === 'codex') {
    const id = m.params?.threadId ?? m.result?.thread?.id;
    if (id) {
      const thread = liveThreads.get(id) ?? { id, status: { type: 'idle' }, turns: [] };
      if (m.params?.status) thread.status = m.params.status;
      if (m.params?.turn) {
        thread.turns = thread.turns.filter((turn) => turn.id !== m.params.turn.id).concat(m.params.turn);
      }
      liveThreads.set(id, thread);
    }
  }
  process.stdout.write(JSON.stringify(m) + '\n');
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const inbox = [];
const waiters = [];
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    if (stdinLog) appendFileSync(stdinLog, line + '\n');
    const msg = JSON.parse(line);
    if (pi && msg.type === 'get_state' && stateReplies-- <= 0) {
      out({ id: msg.id, type: 'response', command: 'get_state', success: true, data: piState });
      continue;
    }
    // Recovery reads live state without consuming the next recorded command
    // response or resuming the hosted writer.
    // Like the CLI, claude answers `initialize` (hook registration) at once,
    // so it never stands in for a recorded interrupt receipt.
    if (kind === 'claude' && msg.type === 'control_request' && ['initialize', 'set_permission_mode'].includes(msg.request?.subtype)) {
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id,
        response: { claude_code_version: process.env.FAKE_CLAUDE_VERSION ?? '2.1.302' } } });
      continue;
    }
    // An old claude that does not know the context request says so at once.
    if (kind === 'claude' && msg.type === 'control_request' && msg.request?.subtype === 'get_context_usage') {
      out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: 'Unsupported control request subtype: get_context_usage' } });
      continue;
    }
    if (kind === 'codex' && msg.method === 'thread/unsubscribe') {
      out({ id: msg.id, result: {} });
      continue;
    }
    if (kind === 'codex' && msg.method === 'thread/backgroundTerminals/list') {
      out({ id: msg.id, result: { data: [], nextCursor: null } });
      continue;
    }
    if (kind === 'codex' && msg.method === 'thread/read') {
      out({ id: msg.id, result: { thread: liveThreads.get(msg.params.threadId)
        ?? { id: msg.params.threadId, status: { type: 'idle' }, turns: [] } } });
      continue;
    }
    if (process.env.FAKE_DEBUG) process.stderr.write(`fake: in ${msg.type ?? msg.method ?? msg.id} waiters=${waiters.length}\n`);
    const w = waiters.findIndex((x) => x.pred(msg));
    if (w >= 0) waiters.splice(w, 1)[0].resolve(msg);
    else inbox.push(msg);
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));

function next(pred) {
  const i = inbox.findIndex(pred);
  if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
  return new Promise((resolve) => waiters.push({ pred, resolve }));
}

function finishGate(m) {
  if (!process.env.FAKE_RESTART_GATE || held) return null;
  const last = m.type === 'result' || m.type === 'agent_end' || m.event === 'result'
    || m.method === 'turn/completed' || m.method === 'thread/status/changed' && m.params?.status?.type === 'idle'
    || m.result?.stopReason || m.event === 'step_update'
    || m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk'
    || m.type === 'message_start' && m.message?.role === 'assistant';
  if (!last) return null;
  held = true;
  process.stderr.write('helm-fixture-ready-to-restart\n');
  return next(req => req.helmTestRestart === true);
}

if (kind === 'claude') {
  const asked = new Set(lines.filter((m) => m.type === 'control_request').map((m) => m.request_id));
  await next((m) => m.type === 'user');
  for (const m of lines) {
    const gate = finishGate(m); if (gate) await gate;
    if (m.type === 'control_request') {
      out(m);
      if (process.env.FAKE_DEBUG) process.stderr.write(`fake: waiting for response to ${m.request_id}\n`);
      await next((x) => x.type === 'control_response' && x.response?.request_id === m.request_id);
      if (process.env.FAKE_DEBUG) process.stderr.write(`fake: resumed after ${m.request_id}\n`);
      continue;
    }
    if (m.type === 'control_response') {
      // The CLI acknowledges our permission answers with a control_response
      // of its own; those just print. A response to a request helm sent (an
      // interrupt receipt) waits for the test to send that request.
      if (asked.has(m.response?.request_id)) { out(m); continue; }
      const req = await next((x) => x.type === 'control_request');
      out({ ...m, response: { ...m.response, request_id: req.request_id } });
      continue;
    }
    if (m.type === 'user' && m.isReplay) { out(m); continue; }
    out(m);
    await sleep(2);
  }
  // Like the CLI: stay alive until stdin closes.
} else if (pi) {
  // Pi-family RPC: driver commands are `{id, type}` and answer as
  // `{type:"response", command:<that type>}`. A `{"type":"await","on":X}`
  // fixture record pauses the replay until the driver writes a matching
  // stdin frame (abort, extension_ui_response) - the same request/answer
  // pairing the ACP fixtures get from id+method.
  for (const m of lines) {
    const gate = finishGate(m); if (gate) await gate;
    if (m.type === 'await') {
      await next((x) => x.type === m.on && (m.id === undefined || x.id === m.id));
      continue;
    }
    if (m.type === 'response') {
      const req = await next((x) => x.id !== undefined && x.type === m.command);
      out({ ...m, id: req.id });
      continue;
    }
    out(m);
    await sleep(2);
  }
} else if (kind === 'agy') {
  // agy stream-json: init/result events print when their turn comes; a
  // {"event":"user"} fixture record waits for the driver's stdin user
  // message; {"event":"await","on":"interrupt"} waits for that stdin frame.
  for (const m of lines) {
    const gate = finishGate(m); if (gate) await gate;
    if (m.event === 'user') {
      await next((x) => x.event === 'user');
      continue;
    }
    if (m.event === 'await') {
      await next((x) => x.event === m.on);
      continue;
    }
    out(m);
    await sleep(2);
  }
} else if (process.env.FAKE_RESTART_GATE && ['devin', 'opencode'].includes(kind)) {
  // The two daemon versions can ask for different settings before the same
  // prompt. Reply by request method and keep the prompt ID for the final result.
  const initialized = lines.find(m => m.result?.protocolVersion).result;
  const created = lines.find(m => m.result?.sessionId).result;
  const updates = lines.filter(m => m.method === 'session/update');
  const user = m => m.params.update.sessionUpdate === 'user_message_chunk';
  const completed = lines.find(m => m.result?.stopReason).result;
  let promptId;
  for (;;) {
    const req = await next(m => m.helmTestRestart || m.id !== undefined && m.method);
    if (req.method === 'session/prompt') {
      promptId = req.id;
      updates.filter(user).forEach(out);
      process.stderr.write('helm-fixture-ready-to-restart\n');
    } else if (req.helmTestRestart) {
      updates.filter(m => !user(m)).forEach(out);
      out({ id: promptId, result: completed });
      break;
    } else {
      const result = req.method === 'initialize' ? initialized
        : req.method === 'session/new' ? created : { configOptions: created.configOptions };
      out({ id: req.id, result });
    }
  }
} else if (kind === 'antigravity') {
  // The managed Google agent is plain ACP plus one off-protocol habit: it
  // prints its OAuth URL as a raw stdout line while `authenticate` is still
  // pending. {"print_on_request":"authenticate","line":"..."} waits for that
  // request, prints the line verbatim, and leaves the request unanswered -
  // so a fixture can end right there and keep the sign-in open.
  for (const m of lines) {
    const gate = finishGate(m); if (gate) await gate;
    if (m.print_on_request) {
      const req = await next((x) => x.id !== undefined && x.method === m.print_on_request);
      inbox.unshift(req);
      process.stdout.write(m.line + '\n');
      continue;
    }
    if (m.id !== undefined && m.method) {
      out(m);
      await next((x) => x.id === m.id && ('result' in x || 'error' in x));
      continue;
    }
    if (m.id !== undefined) {
      const req = await next((x) => x.id !== undefined && x.method);
      out({ ...m, id: req.id });
      continue;
    }
    out(m);
    await sleep(2);
  }
} else {
  for (const m of lines) {
    const gate = finishGate(m); if (gate) await gate;
    if (m.id !== undefined && m.method) {
      out(m);
      await next((x) => x.id === m.id && ('result' in x || 'error' in x));
      continue;
    }
    if (m.id !== undefined) {
      const req = await next((x) => x.id !== undefined && x.method);
      out({ ...m, id: req.id });
      continue;
    }
    out(m);
    await sleep(Number(process.env.FAKE_EVENT_MS ?? 2));
  }
}
