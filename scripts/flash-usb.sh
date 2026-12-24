#!/usr/bin/env bash
# Thin USB flash wrapper: delegates to native Blood `lark fw flash`.
set -euo pipefail

REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
exec "$REPO_DIR/scripts/lark" fw flash "$@"
