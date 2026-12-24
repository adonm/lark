#!/usr/bin/env bash
# Thin verification gate wrapper: delegates to native Blood `lark check`.
set -euo pipefail

REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
exec "$REPO_DIR/scripts/lark" check "$@"
