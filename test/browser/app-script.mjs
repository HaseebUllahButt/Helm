// Builds a test page's script the way the real app is built: what the app loads
// only when it needs it (diagrams, math, most screens) stays in files of its own.
// As one file it was 12.8 MB, and each page spent 5 to 12 seconds reading it.
import { build } from 'esbuild';
import { basename } from 'node:path';

const ORIGIN = 'https://helm-parts.test/';

/** Takes esbuild options. Returns a function that adds the built script to a page. */
export async function appScript(options) {
  const { outputFiles } = await build({ ...options, bundle: true, write: false, format: 'esm', jsx: 'automatic',
    splitting: true, outdir: '/parts', entryNames: 'main', chunkNames: '[name]-[hash]' });
  const files = new Map(outputFiles.map((file) => [basename(file.path), file.text]));
  const served = new WeakSet();
  let added = 0;
  return async (page) => {
    if (!served.has(page)) {
      served.add(page);
      await page.route(`${ORIGIN}**`, (route) => {
        const body = files.get(new URL(route.request().url()).pathname.slice(1));
        return body === undefined ? route.fulfill({ status: 404 })
          : route.fulfill({ contentType: 'text/javascript; charset=utf-8', headers: { 'access-control-allow-origin': '*' }, body });
      });
    }
    // A page runs a module once for each address: a new one runs it again.
    await page.addScriptTag({ url: `${ORIGIN}main.js?${added += 1}`, type: 'module' });
  };
}
