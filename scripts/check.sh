#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

case "$#:${1-}" in
    0:|1:--fast|2:--fast) ;;
    *) printf 'Usage: %s [--fast [ref]]\n' "$0" >&2; exit 2 ;;
esac
mode=${1-}

# shellcheck source=scripts/lib/timeit.sh
source scripts/lib/timeit.sh

# --fast lives in its own script so the gate stays small. It sources the same
# phases and timer as this one.
if [[ $mode == --fast ]]; then
    exec ./scripts/check-fast.sh "${2-}"
fi

# shellcheck source=scripts/lib/phases.sh
source scripts/lib/phases.sh

timeit shell phase_shell
timeit blood phase_blood
timeit c-host phase_c_host
timeit repo phase_repo_checks
timeit diagrams phase_diagrams

# Record the last green full gate for --fast's default base.
if [[ $# == 0 ]]; then
    git rev-parse HEAD > "$(git rev-parse --git-dir)/lark-check-green"
fi

time_summary
