import { inspect } from 'node:util';

export default async function* report(source) {
  for await (const { type, data } of source) {
    if ((type !== 'test:pass' && type !== 'test:fail') || !data.file) continue;
    const { file, name, line, column, skip, todo, details } = data;
    const error = details?.error;
    yield JSON.stringify({ file, name, line, column,
      status: skip !== undefined || todo !== undefined ? 'skipped' : type === 'test:pass' ? 'passed' : 'failed',
      error: error && inspect(error.cause ?? error, { colors: false, depth: 3 }).slice(0, 2_000),
    }) + '\n';
  }
}
