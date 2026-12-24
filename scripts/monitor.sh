#!/usr/bin/env bash
# Thin serial monitor wrapper: delegates to native Blood `lark fw monitor`.
set -euo pipefail

REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
exec "$REPO_DIR/scripts/lark" fw monitor "$@"
