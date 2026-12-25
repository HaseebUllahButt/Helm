/**
 * For a long loop: `if (due()) await breathe()` lets waiting messages and
 * replies through after `ms` of work. A round that is not due awaits nothing.
 */
export function breather(ms = 40) {
  let since = Date.now();
  return {
    due: () => Date.now() - since >= ms,
    breathe: async () => { await new Promise((resolve) => setImmediate(resolve)); since = Date.now(); },
  };
}
