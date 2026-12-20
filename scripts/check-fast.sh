#!/usr/bin/env bash
# Run the checks plausibly affected by the diff against a base ref.
# This is the inner loop, never the gate: CI runs scripts/check.sh.
# See docs/testing.md.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

if (( $# > 1 )); then
    printf 'Usage: %s [ref]\n' "$0" >&2
    exit 2
fi

# shellcheck source=scripts/lib/timeit.sh
source scripts/lib/timeit.sh
# shellcheck source=scripts/lib/phases.sh
source scripts/lib/phases.sh

fast_base() {
    local green
    if [[ -n ${1-} ]]; then printf '%s\n' "$1"; return; fi
    if [[ -n ${LARK_FAST_BASE-} ]]; then printf '%s\n' "$LARK_FAST_BASE"; return; fi
    green=$(git rev-parse --git-dir)/lark-check-green
    if [[ -s $green && $(<"$green") =~ ^[0-9a-f]{40}$ ]] &&
       git merge-base --is-ancestor "$(<"$green")" HEAD 2>/dev/null; then
        printf '%s\n' "$(<"$green")"
        return
    fi
    printf 'origin/main\n'
}

phase_tear_fast() {
    LARK_TEAR_RUNS=${LARK_TEAR_RUNS:-20} phase_tear_models
}

fast_mode() {
    local base merge f
    local -a changed=()
    local brain=0 shell=0 python=0 c_host=0 web=0 diagrams=0 policy_lint=0

    base=$(fast_base "${1-}")
    merge=$(git merge-base "$base" HEAD) || {
        printf 'fast: cannot find a merge base for %s\n' "$base" >&2
        exit 2
    }
    mapfile -t changed < <({ git diff --name-only "$merge" -- .; git ls-files --others --exclude-standard; } | sort -u)
    printf 'fast: %d changed file(s) since %s (%.12s)\n' "${#changed[@]}" "$base" "$merge"
    if ((${#changed[@]} == 0)); then
        printf 'fast: nothing changed; run ./scripts/check.sh before any push\n'
        return
    fi

    for f in "${changed[@]}"; do
        case $f in
            brain/*) brain=1; policy_lint=1 ;;
            firmware/*) c_host=1; policy_lint=1 ;;
            web/*) web=1; policy_lint=1 ;;
            scripts/*.sh|scripts/lark) shell=1; python=1; policy_lint=1 ;;
            scripts/*) python=1; policy_lint=1 ;;
            agents/*|.github/*) policy_lint=1 ;;
            docs/diagrams/*) diagrams=1 ;;
        esac
    done

    if ((brain)); then
        timeit brain phase_brain
        timeit tear-pins phase_tear_pins
        timeit tear phase_tear_fast
    else
        printf 'fast: skip brain and Tear tests (no brain/ change)\n'
    fi
    if ((web)); then
        if ((brain)); then
            printf 'fast: web typecheck covered by brain phase\n'
        else
            timeit web phase_web_typecheck
        fi
    else
        printf 'fast: skip web typecheck (no web/ change)\n'
    fi
    if ((shell)); then timeit shell phase_shell; else printf 'fast: skip shell checks (no scripts/*.sh change)\n'; fi
    if ((python)); then timeit python phase_python; else printf 'fast: skip Python tests (scripts/ unchanged)\n'; fi
    if ((c_host)); then timeit c-host phase_c_host; else printf 'fast: skip host C tests (firmware unchanged)\n'; fi
    if ((diagrams)); then timeit diagrams phase_diagrams; else printf 'fast: skip diagrams (no docs/diagrams/ change)\n'; fi
    if ((policy_lint)); then timeit lint-shims ./scripts/lint-shims.sh; else printf 'fast: skip policy lint (no code/scripts/web change)\n'; fi

    printf 'fast: subset only, not the gate; run ./scripts/check.sh before push\n'
}

fast_mode "${1-}"
time_summary
