import { execFile } from 'node:child_process';

// Every entry point uses the same saved tool. Never take a command, folder,
// account or target machine from a message.
export function dotInbox(tool, { action, text, id, limit = 50, before }) {
  if (!tool) throw new Error('The Dot inbox is unavailable.');
  // Dot can answer more than once: a later answer replaces the saved text.
  const sending = action === 'send' || action === 'reply';
  if (sending) {
    if (typeof text !== 'string' || !text.trim()) throw new Error('Enter a message.');
    if (typeof id !== 'string' || !/^[a-f0-9]{16}$/.test(id)) throw new Error('Invalid message ID.');
  } else if (action !== 'history' || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('Invalid Dot request.');
  }
  if (before != null && (sending || typeof before !== 'string' || !/^[a-f0-9]{16}$/.test(before))) {
    throw new Error('Invalid Dot history position.');
  }
  const [cmd, ...base] = tool.argv;
  const args = action === 'reply' ? ['reply', '--replace', id, '-'] : sending ? ['send', '--id', id, '-'] : ['history', '--limit', String(limit)];
  if (before) args.push('--before', before);
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, [...base, ...args], {
      cwd: tool.cwd || undefined, timeout: 20000, maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout) => {
      if (error) return reject(new Error('Cannot reach the Dot inbox. Check the dot-task tool.'));
      try {
        const response = JSON.parse(stdout);
        if (sending ? response.id === id : Array.isArray(response.messages)) return resolve(response);
      } catch { /* Keep the tool output private. */ }
      reject(new Error('The Dot inbox did not confirm this request.'));
    });
    child.stdin.on('error', () => {}); // execFile reports early exits.
    child.stdin.end(sending ? text : '');
  });
}
