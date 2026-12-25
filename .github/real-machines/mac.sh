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
# What a Mac user is told to install, and what some tests need.
brew install --quiet rsync > /dev/null 2>&1
npx playwright install chromium > /dev/null 2>&1
# The Chrome on this Mac refuses the add-on that a test loads.
export HELM_TEST_CHROMIUM=$(node -p "require('@playwright/test').chromium.executablePath()")
sudo ifconfig lo0 alias 127.0.0.2
# This test runs every other test two more times.
if [ "$ALL" = yes ]; then KEEP=(); for f in "${FILES[@]}"; do [ "$f" = test/main-suite-off.test.mjs ] || KEEP+=("$f"); done; FILES=("${KEEP[@]}"); fi
OUT="$RUNNER_TEMP/tests.txt"
STATUS=0
node --test --test-concurrency=3 --test-timeout=90000 --test-reporter=spec "${FILES[@]}" > "$OUT" 2>&1 || STATUS=1
grep -E '^ℹ (tests|pass|fail|cancelled|skipped)' "$OUT"
awk '/failing tests/ { on = 1 } /^test at / { n = 0 } on && n++ < 40' "$OUT"
# Helm in the background does not see Homebrew in its PATH.
NODE=$(command -v node)
if PATH=/usr/bin:/bin "$NODE" --input-type=module -e "const { rsyncCommand } = await import('$PWD/packages/connect/src/rsync.js'); console.log('✔ Helm uses ' + rsyncCommand());"
then :; else echo '✖ Helm did not find the rsync from Homebrew'; STATUS=1; fi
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
