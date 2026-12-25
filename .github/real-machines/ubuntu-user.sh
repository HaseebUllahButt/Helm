# Runs as the user in Ubuntu inside Windows: install Helm and start it.
{
set -e
cd ~
curl -fsSL "https://raw.githubusercontent.com/$REPO/$SHA/install.sh" -o install.sh
HELM_REPO="https://github.com/$REPO.git" HELM_BRANCH="$BRANCH" bash install.sh < /dev/null
~/.local/bin/helm start < /dev/null
for _ in $(seq 30); do curl -fsS http://127.0.0.1:8787/api/health > /dev/null 2>&1 && break; sleep 1; done
curl -fsS http://127.0.0.1:8787/api/health; echo
# The logout file of Ubuntu can fail, and set -e would report that here.
set +e
exit 0
}
