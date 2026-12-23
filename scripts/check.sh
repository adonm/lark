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

phase_hygiene() {
    local view status path size magic
    if [[ -n $(git ls-files -- ':(glob)**/sdkconfig.local' ':(glob)**/lark.env') ]]; then
        printf 'sdkconfig.local and lark.env must not be tracked\n' >&2
        exit 1
    fi
    if [[ -n $(git ls-files -- ':(glob)blood/.blood/**' ':(glob)blood/bin/**' ':(glob)blood/target/**') ]]; then
        printf 'Blood build artifacts must not be tracked\n' >&2
        exit 1
    fi
    for view in --cached --; do
        status=0
        # Split the literal so this script passes its own check.
        git grep -lF -e '/var/'home/ "$view" || status=$?
        if (( status != 1 )); then
            printf 'Tracked-file path check failed\n' >&2
            exit 1
        fi
    done
    # Tracked binaries and large blobs do not belong in git: they bloat every
    # clone and bypass review.
    while IFS= read -r -d '' path; do
        [[ -f $path ]] || continue
        size=$(wc -c <"$path")
        if ((size > 2 * 1024 * 1024)); then
            printf 'tracked file %s is %d bytes; keep files over 2 MiB out of git\n' "$path" "$size" >&2
            exit 1
        fi
        magic=$(od -An -tx1 -N4 -- "$path" | tr -d ' \n')
        if [[ $magic == 7f454c46 || $magic == feedface || $magic == cefaedfe ||
              $magic == feedfacf || $magic == cffaedfe || $magic == cafebabe ||
              $magic == 4d5a* ]]; then
            printf 'tracked binary %s (magic %s) must not be committed\n' "$path" "$magic" >&2
            exit 1
        fi
    done < <(git ls-files -z)
    ./scripts/lint-shims.sh
    printf 'PASS tracked-file hygiene\n'
}

timeit shell phase_shell
timeit blood phase_blood
timeit c-host phase_c_host
timeit hygiene phase_hygiene
timeit diagrams phase_diagrams
timeit doc-sync phase_doc_sync

# Record the last green full gate for --fast's default base.
if [[ $# == 0 ]]; then
    git rev-parse HEAD > "$(git rev-parse --git-dir)/lark-check-green"
fi

time_summary
