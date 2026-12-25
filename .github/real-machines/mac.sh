#!/bin/bash
# Runs on a real Mac: the chosen tests, or every test and an admin command.
set -uo pipefail
cd "$HOME/.helm-src" || exit 1
# macOS puts temporary files behind a link and in a long path. Neither is what
# these tests check, and a socket path has a limit of 104 letters.
export TMPDIR=/private/tmp/ht
mkdir -p "$TMPDIR"
FILES=()
while IFS= read -r line; do
  if [[ "$line" =~ ^test/[A-Za-z0-9._/-]+\.test\.mjs$ ]]; then FILES+=("$line"); fi
done <<< "$MESSAGE"
ALL=no
if [ "${#FILES[@]}" = 0 ]; then ALL=yes; FILES=(test/*.test.mjs); fi
OUT="$RUNNER_TEMP/tests.txt"
STATUS=0
node --test --test-concurrency=3 --test-timeout=90000 --test-reporter=spec "${FILES[@]}" > "$OUT" 2>&1 || STATUS=1
grep -E '^ℹ (tests|pass|fail|cancelled|skipped)' "$OUT"
sed -n '/failing tests/,$p' "$OUT" | head -c 60000
if [ "$ALL" = yes ]; then
  echo 'An admin command with the real sudo:'
  cat > "$TMPDIR/sudo.mjs" <<'JS'
import { existsSync } from 'node:fs';
const { runAsAdmin } = await import(`${process.cwd()}/packages/connect/src/sudo.js`);
const mark = '/private/tmp/helm-went-on';
await runAsAdmin(`sleep 30; touch ${mark}`, { timeoutMs: 2000 });
await new Promise(done => setTimeout(done, 1500));
if (existsSync(mark)) { console.log('✖ the next step ran after the stop'); process.exit(1); }
console.log('✔ the whole command stopped');
JS
  node "$TMPDIR/sudo.mjs" || STATUS=1
  if pgrep -f 'sleep 3[0]' > /dev/null; then echo '✖ a part of the command still runs'; STATUS=1; fi
fi
exit $STATUS
