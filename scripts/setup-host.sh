#!/usr/bin/env bash
# Thin host setup bootstrapper: delegates verified model/binary downloads, builds,
# systemd unit generation, and readiness checks to native Blood `lark setup`.
set -euo pipefail
umask 077

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
exec "$REPO_DIR/scripts/lark" setup "$@"
