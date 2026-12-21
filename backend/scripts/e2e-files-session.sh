#!/usr/bin/env bash
# e2e-files-session.sh — run scripts/e2e-files-session.mjs against two
# throwaway sshd containers of its own (never the shared ssh-alpha/bravo/
# charlie ones, whose authorized_keys other suites write):
#
#   sfe2e-key  key-only login with a key this run generates — a Keystore
#              (credential-mode) server in Shellius
#   sfe2e-ca   certificate login: sshd trusts the run's org CA
#              (TrustedUserCAKeys), so Shellius certificates work, including
#              FILES_ONLY ones (force-command=internal-sftp, no extensions)
#
# Both are built from docker/Dockerfile.e2e-ssh, on their own Docker network,
# with no published ports, and are removed at the end (also on failure).
#
# Usage (from backend/, with backend/.env pointing at a migrated database):
#   bash scripts/e2e-files-session.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
IMAGE="${FILES_E2E_IMAGE:-shellius-files-e2e-ssh}"
NET="sfe2e-net"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/shellius-files-e2e.XXXXXX")"
mkdir -p "$WORK/key" "$WORK/ca" "$WORK/conf"
chmod 755 "$WORK" "$WORK/key" "$WORK/ca" "$WORK/conf"
: > "$WORK/key/authorized_keys"
: > "$WORK/ca/authorized_keys"
: > "$WORK/ca/ca.pub"
chmod 644 "$WORK"/key/authorized_keys "$WORK"/ca/authorized_keys "$WORK"/ca/ca.pub

# Certificate login: trust the CA the script writes into ca.pub. sshd reads
# this file on every authentication, so it can be filled in after start.
printf '%s\n' 'TrustedUserCAKeys /etc/ssh/e2e-keys/ca.pub' > "$WORK/conf/ca.conf"
chmod 644 "$WORK/conf/ca.conf"

cleanup() {
  docker rm -f sfe2e-key sfe2e-ca >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

docker build -q -t "$IMAGE" -f "$REPO/docker/Dockerfile.e2e-ssh" "$REPO/docker" >/dev/null
docker network create "$NET" >/dev/null 2>&1 || true
docker run -d --name sfe2e-key --hostname sfe2e-key --network "$NET" \
  -v "$WORK/key:/etc/ssh/e2e-keys:ro" "$IMAGE" >/dev/null
docker run -d --name sfe2e-ca --hostname sfe2e-ca --network "$NET" \
  -v "$WORK/ca:/etc/ssh/e2e-keys:ro" \
  -v "$WORK/conf/ca.conf:/etc/ssh/sshd_config.d/ca.conf:ro" "$IMAGE" >/dev/null

ip_of() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"; }

FILES_E2E_KEY_HOST="$(ip_of sfe2e-key)" \
FILES_E2E_CA_HOST="$(ip_of sfe2e-ca)" \
FILES_E2E_KEY_DIR="$WORK/key" \
FILES_E2E_CA_DIR="$WORK/ca" \
  node "$HERE/e2e-files-session.mjs"
