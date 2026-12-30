import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { retainAssets } from './retainAssets.mjs';
import { stampIcons } from './stampIcons.mjs';
import { stampBuild } from './stampBuild.mjs';

// Compress only the files needed to open the app and its first chat.
// The relay can still serve old builds that have no compressed copies.
const compress = promisify(brotliCompress);
function precompress(): Plugin {
  return {
    name: 'helm-precompress',
    apply: 'build',
    generateBundle: {
      // Vite rewrites preload links and font URLs in its own bundle hooks.
      order: 'post',
      async handler(_, bundle) {
        await Promise.all(Object.values(bundle).map(async file => {
          if (!/^assets\/(index|react|text|chatScreens|highlight|NewChat|EnvView|Home|Controls|Palette)-[\w-]+\.(js|css)$/.test(file.fileName)) return;
          const source = await compress(file.type === 'chunk' ? file.code : file.source, {
            params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
          });
          this.emitFile({ type: 'asset', fileName: file.fileName + '.br', source });
        }));
      },
    },
  };
}

// The files that the app loads right after it starts. The worker (public/sw.js)
// brings them with a new version, so the first chat opens without a download.
function nameFiles(): Plugin {
  return {
    name: 'helm-name-files',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: (html, { bundle }) => {
        const names = Object.keys(bundle ?? {}).map(name => name.replace('assets/', ''))
          .filter(name => /^(text|chatScreens|highlight|NewChat|EnvView|Home|Controls|Palette)-[\w-]+\.(js|css)$/.test(name));
        return html.replace('</head>', `  <meta name="helm-files" content="${names.join(' ')}" />\n  </head>`);
      },
    },
  };
}

// Keep React across updates. The chat loads after the first list, including
// Markdown so a missing highlighter never leaves raw code fences.
export default defineConfig({
  plugins: [react(), retainAssets(), stampIcons(), stampBuild(), nameFiles(), precompress()],
  server: { port: 5273 },
  build: {
    outDir: 'dist',
    // Avoid compressing every chunk just to print its size in the build log.
    reportCompressedSize: false,
    // Keep open PWAs working during and after a deploy. The plugin expires
    // old hashed files after a week, once the new build has been written.
    emptyOutDir: false,
    sourcemap: true,
    // Helm's page rules block fonts packed into the CSS: KaTeX's small
    // fonts must stay separate files.
    assetsInlineLimit: (file: string) => (/\.(woff2?|ttf)$/.test(file) ? false : undefined),
    rollupOptions: {
      output: { manualChunks: {
        react: ['react', 'react-dom', 'react-dom/client'],
        // These seldom change. Alone, a Helm update does not download them again.
        text: ['marked', 'dompurify'],
      } },
    },
  },
});
