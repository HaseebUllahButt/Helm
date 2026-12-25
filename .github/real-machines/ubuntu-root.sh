# Runs as root in a new Ubuntu inside Windows.
{
set -e
test "$(ps -p 1 -o comm=)" = systemd
systemctl is-system-running --wait || true
useradd -m -s /bin/bash tester
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq < /dev/null
apt-get install -y -qq git curl xz-utils build-essential python3 < /dev/null > /dev/null
BASE=https://nodejs.org/dist/latest-v24.x
FILE=$(curl -fsSL $BASE/ | grep -o 'node-v24[0-9.]*-linux-x64\.tar\.xz' | head -1)
curl -fsSL "$BASE/$FILE" | tar xJ -C /usr/local --strip-components=1
echo "Ubuntu is ready: $(uname -r), Node $(node --version)"
exit 0
}
