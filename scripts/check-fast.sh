#!/usr/bin/env bash
# Thin diff-scoped check wrapper: delegates to native Blood `lark check --fast`.
set -euo pipefail

REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
exec "$REPO_DIR/scripts/lark" check --fast "$@"
