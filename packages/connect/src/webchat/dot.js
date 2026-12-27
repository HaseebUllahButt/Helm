import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ownNode } from '../own-node.js';

const cli = fileURLToPath(new URL('../../bin/helm.js', import.meta.url));

// Send text on stdin. Keep messages out of command lines and error reports.
function runTool(machine, args, input, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(ownNode(), [cli, 'tools', 'run', '--machine', machine, 'dot-task', ...args],
      { signal, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) return reject(new Error(stderr.trim().split('\n').at(-1) || 'Cannot reach the Dot inbox.'));
        try { resolve(JSON.parse(stdout)); }
        catch { reject(new Error('The Dot inbox returned an unreadable response.')); }
      });
    child.stdin.on('error', () => {}); // execFile reports early exits.
    child.stdin.end(input);
  });
}

// Never retry a send. Stopping the wait must not delete an accepted request.
export async function askDot({ machine, sessionId, text, tool = runTool, signal, sending, queued }) {
  if (!machine) throw new Error('Choose the machine with the Dot inbox.');
  signal.throwIfAborted();
  sending();
  const { id } = await tool(machine, ['send', '-'], `[Helm chat ${sessionId}]\n${text}`);
  if (!/^[a-f0-9]{16}$/.test(id)) throw new Error('Check the Dot inbox before sending again. No task ID came back.');
  queued(id);
  while (!signal.aborted) {
    const task = await tool(machine, ['result', id, '--wait', '60'], '', signal);
    if (task.id !== id) throw new Error('The Dot reply has a different task ID.');
    if (typeof task.reply === 'string') return task.reply;
    if (task.reply !== null) throw new Error('Cannot read the Dot reply.');
  }
  return '';
}
