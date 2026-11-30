import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';
import { systemChromium } from '../../packages/connect/src/chromium-find.js';

const entry = `
  import React, { act } from 'react';
  import { createRoot } from 'react-dom/client';
  import { DrivenSession } from './apps/web/src/session/DrivenSession';
  import { apply, emptyLog } from './apps/web/src/session/types';

  const env = { id: 'machine', name: 'Machine', info: {}, online: true };
  const noop = () => {};
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.probe = async states => {
    const host = document.createElement('div');
    const root = createRoot(host);
    const results = [];
    for (const state of states) {
      const log = emptyLog();
      for (const event of state.events) apply(log, event);
      Object.assign(log, { loaded: true, status: state.session.status });
      globalThis.deliveryTestLog = log;
      const client = {
        pendingActions: () => state.pending,
        failedActions: () => state.failed,
        holdsDelivery: () => !!(state.pending.length || state.failed.length),
        on: () => noop,
        rpc: async (_env, method) => {
          if (method === 'session.delivery-setting') {
            if (!state.settingReadable) throw new Error('Unknown method: session.delivery-setting');
            return { on: false };
          }
          return { models: [], commands: [], sessions: [], changes: [], events: [], branches: [] };
        },
        poll: async () => {},
        connectionState: () => ({ online: true, reachable: true }),
        resumeActions: async () => [],
      };
      await act(async () => {
        root.render(React.createElement(DrivenSession, {
          key: results.length, client, env, session: state.session,
          machines: [env, { id: 'remote', name: 'Remote', info: {}, online: state.helperOnline }],
          onBack: noop, onClosed: noop, onArchived: noop, onSession: noop,
        }));
      });
      const buttons = [...host.querySelectorAll('button')].flatMap(button => {
        const label = button.textContent.trim();
        const title = button.getAttribute('aria-label') ?? button.title;
        if (button.classList.contains('stop')) return ['Stop'];
        return ['Retry', 'Send again'].filter(name => label === name || title === name);
      });
      const failures = [...host.querySelectorAll('.failed-delivery')].map(card => ({
        draft: card.querySelector('.failed-send-text')?.textContent.trim(),
        error: [...card.querySelectorAll('p')].at(-1)?.textContent.trim(),
        retry: [...card.querySelectorAll('button')].some(button => button.textContent.trim() === 'Retry'),
      }));
      const errors = [...host.querySelectorAll('.thread-recovery[role="alert"]:not(.failed-delivery), .turn-error, .error[role="alert"]')]
        .map(node => node.textContent.trim());
      results.push({ buttons, errors, failures });
    }
    await act(async () => root.unmount());
    return results;
  };
`;

export async function buildUi(repo) {
  const bundle = await build({
    absWorkingDir: repo,
    stdin: { contents: entry, resolveDir: repo, loader: 'js' },
    bundle: true, write: false, format: 'iife', logLevel: 'error', target: 'chrome120',
    loader: { '.css': 'empty', '.woff2': 'empty', '.svg': 'empty' },
    plugins: [{
      name: 'inject-delivery-history',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/useSessionLog$/ }, () => ({ path: 'session-log', namespace: 'test' }));
        builder.onLoad({ filter: /^session-log$/, namespace: 'test' }, () => ({
          contents: 'export const useSessionLog = () => ({ log: globalThis.deliveryTestLog, refresh() {} });',
        }));
      },
    }],
  });
  return bundle.outputFiles[0].text;
}

export async function openUi(t, main, branch) {
  const executablePath = process.env.HELM_TEST_CHROMIUM
    || (!existsSync(chromium.executablePath()) ? systemChromium() : undefined)
    || undefined;
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());
  const scripts = await Promise.all([buildUi(main), buildUi(branch)]);
  return Promise.all(scripts.map(async script => {
    const page = await browser.newPage();
    await page.route('**/*', route => route.request().url() === 'http://delivery-off.test/'
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' })
      : route.abort());
    await page.goto('http://delivery-off.test/');
    await page.addScriptTag({ content: script });
    return states => page.evaluate(data => globalThis.probe(data), states);
  }));
}

export async function buildClient(repo) {
  const { outputFiles } = await build({
    absWorkingDir: repo, entryPoints: [join(repo, 'apps/web/src/client.ts')],
    bundle: true, write: false, format: 'cjs', target: 'node22',
  });
  return outputFiles[0].text;
}
