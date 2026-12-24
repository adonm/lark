#!/usr/bin/env bash
# Thin firmware Blood builder wrapper: delegates to native Blood `lark fw blood`.
set -euo pipefail

REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
exec "$REPO_DIR/scripts/lark" fw blood "$@"
