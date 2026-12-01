import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

// Run the command bodies with the real send code. Replace the machine link,
// microphone, and speech service with the same fixtures on both sides.
export async function loadCli(repo, reliableInput) {
  const bin = pathToFileURL(join(repo, 'packages/connect/bin/helm.js'));
  const file = ts.createSourceFile(bin.href, readFileSync(bin, 'utf8'), ts.ScriptTarget.Latest, true);
  const functions = new Map(file.statements.filter(ts.isFunctionDeclaration).map(node => [node.name?.text, node.getText(file)]));
  const hooks = ['flagOf', 'existsSync', 'readFileSync', 'rmSync', 'process', 'setTimeout', 'notify', 'transcribeSomewhere',
    'compress', 'DICTATE_PID', 'DICTATE_WAV', 'findSession', 'brainRpc', 'hubRpc', 'requireNetwork', 'M',
    'rest', 'die', 'shortId', 'waitingFor', 'reliableInput', 'inputDeliveryNote', 'console', 'loadModule'];
  const compile = name => new Function(...hooks, `return (${functions.get(name).replaceAll('await import(', 'await loadModule(')})();`);
  const say = compile('say');
  const dictate = compile('dictate');
  const { runMessageCommand } = await import(new URL('../src/agent-message-cli.js', bin));
  const { findNetworkSession } = await import(new URL('../src/brain.js', bin));
  const protocol = await import(pathToFileURL(join(repo, 'packages/protocol/reliable-input.js')));
  const loadModule = path => path === '../src/voice.js' ? { levelOfWav: () => 1, SILENCE_RMS: 0.1 } : import(new URL(path, bin));

  return async function cli(verb, { rpc, id, senderId, messageId, text }) {
    const stdout = [], stderr = [], notices = [];
    const write = value => stdout.push(String(value));
    const findSession = chat => findNetworkSession(chat, {
      machines: { machine: { name: 'Machine' } },
      rpc: (_env, method, params) => rpc(method, params),
    });
    const brainRpc = (_env, method, params) => rpc(method, params);
    const die = message => { throw new Error(message); };
    let code = 0;
    try {
      if (senderId) {
        await runMessageCommand(verb, [id, '--message-id', messageId, '--', text],
          { rpc: brainRpc, self: 'machine', findSession, senderId, write });
      } else {
        await (verb === 'say' ? say : dictate)(
          () => id, () => true, path => path === 'pid' ? '1' : Buffer.from('audio'), () => {},
          { env: {}, kill() {} }, fn => fn(),
          value => notices.push(value), async () => ({ text, via: 'test speech' }), audio => ({ audio, mime: 'audio/wav' }),
          'pid', 'wav', findSession, brainRpc, (_network, _env, method, params) => rpc(method, params),
          () => ({ self: 'machine' }), { SESSION_INPUT: 'session.input' }, [id, text], die,
          value => value.slice(0, 8), machine => stderr.push(`Waiting for ${machine}…`),
          (link, request, opts) => reliableInput(link, request, { ...opts, messageId, sleep: async () => {} }),
          protocol.inputDeliveryNote, { log: write }, loadModule,
        );
      }
    } catch (error) {
      if (['TypeError', 'ReferenceError', 'SyntaxError'].includes(error.name)) throw error;
      // helm.js catches errors, prints the message, and exits with code 1.
      stderr.push(`helm: ${error.message}`);
      code = 1;
    }
    return { code, stdout, stderr, notices };
  };
}
