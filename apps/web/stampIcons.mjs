import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Chrome compares manifest icon URLs before it downloads the images.
// Keep the manifest URL fixed. Only change icon URLs when the artwork changes.
export function stampIcons() {
  return {
    name: 'stamp-helm-icons',
    async writeBundle({ dir }) {
      if (!dir) return;
      const files = ['index.html', 'manifest.webmanifest', 'sw.js'];
      const texts = await Promise.all(files.map(name => readFile(join(dir, name), 'utf8')));
      const pattern = /\/([a-z0-9-]+\.(?:png|svg))\?v=logo/g;
      const icons = new Set(texts.flatMap(text => Array.from(text.matchAll(pattern), m => m[1])));
      const versions = new Map();
      const cache = createHash('sha256');
      for (const name of [...icons].sort()) {
        const data = await readFile(join(dir, name));
        const version = createHash('sha256').update(data).digest('hex').slice(0, 16);
        versions.set(name, version);
        cache.update(name).update(version);
      }
      const revision = cache.digest('hex').slice(0, 16);
      await Promise.all(files.map((name, i) => writeFile(join(dir, name), texts[i]
        .replace(pattern, (_, icon) => `/${icon}?v=${versions.get(icon)}`)
        .replace('__LOGO_VERSION__', revision))));
    },
  };
}
