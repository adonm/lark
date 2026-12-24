#!/usr/bin/env bash
# Thin ESP-VoCat firmware build wrapper: delegates to native Blood `lark fw build`.
set -euo pipefail

REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
exec "$REPO_DIR/scripts/lark" fw build "$@"
