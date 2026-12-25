import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { retainAssets } from './retainAssets.mjs';
import { stampIcons } from './stampIcons.mjs';
import { stampBuild } from './stampBuild.mjs';

/**
 * Three chunks by intent, not by accident:
 *   - `react`, which changes only when the framework is upgraded, so a phone
 *     that has it keeps it across every helm deploy;
 *   - syntax highlighting and the terminal, split through dynamic imports;
 *   - everything else, which is helm itself.
 * The point is the first paint: signing in and picking a machine should not
 * wait on a syntax highlighter or a terminal emulator. Markdown formatting
 * itself stays with the chat so failed optional chunks cannot leave raw fences.
 */
export default defineConfig({
  plugins: [react(), retainAssets(), stampIcons(), stampBuild()],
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
      output: { manualChunks: { react: ['react', 'react-dom', 'react-dom/client'] } },
    },
  },
});
