# shellcheck shell=bash
# Gate phases shared by scripts/check.sh and scripts/check-fast.sh.
host_tests=$(mktemp -d "${TMPDIR:-/tmp}/lark-check.XXXXXXXX")
trap 'rm -rf -- "$host_tests"' EXIT
host_cc=("${CC:-gcc}" -std=c11 -Wall -Wextra -Werror -I firmware/main "-fsanitize=address,undefined"
         -fno-sanitize-recover=all -fno-pie -no-pie)

phase_shell() {
    local script
    for script in scripts/*.sh scripts/lib/*.sh scripts/lark; do
        bash -n "$script"
    done
    if command -v shellcheck >/dev/null; then
        shellcheck -x scripts/*.sh scripts/lib/*.sh scripts/lark
    fi
    printf 'PASS shell checks\n'
}

phase_brain() {
    # Typecheck first, then the entire unified Node suite (brain + edge + pixel).
    (cd brain && npm run --silent typecheck && npm test)
    node --check web/remote/app.js
    printf 'PASS brain typecheck and tests\n'
}

phase_python() { python3 -m unittest discover -s scripts/tests; }

phase_c_host() {
    local entry sources binary
    local -a srcs
    local -a single=(
        "firmware/tests/touch_gesture_test.c firmware/main/touch_gesture.c|touch_gesture"
        "firmware/tests/proto_test.c|proto"
        "firmware/tests/wake_gate_test.c|wake_gate"
        "firmware/tests/net_logic_test.c|net_logic"
        "firmware/tests/telemetry_logic_test.c|telemetry_logic"
        "firmware/tests/audio_logic_test.c|audio_logic"
        "firmware/tests/debug_parse_test.c|debug_parse"
    )
    for entry in "${single[@]}"; do
        IFS='|' read -r sources binary <<<"$entry"
        read -r -a srcs <<<"$sources"
        "${host_cc[@]}" "${srcs[@]}" -o "$host_tests/$binary"
        "$host_tests/$binary"
    done
    printf 'PASS host gesture, protocol, gate, net, telemetry, audio and parse tests\n'

    local board flags
    local -a board_tests=(
        "firmware/tests/frame_test.c firmware/main/frame.c|frame"
        "firmware/tests/gfx_test.c firmware/main/gfx.c|gfx"
        "firmware/tests/display_logic_test.c|display_logic"
        "firmware/tests/pbt_test.c firmware/main/frame.c firmware/main/touch_gesture.c|pbt"
    )
    for board in vocat box3; do
        flags=()
        if [[ "$board" == box3 ]]; then flags+=(-DLARK_BOX3=1); fi
        printf 'Host frame and graphics tests (%s)\n' "$board"
        for entry in "${board_tests[@]}"; do
            IFS='|' read -r sources binary <<<"$entry"
            read -r -a srcs <<<"$sources"
            "${host_cc[@]}" "${flags[@]}" "${srcs[@]}" -o "$host_tests/$binary"
            "$host_tests/$binary"
        done
    done
}

phase_diagrams() {
    python3 - <<'PY'
import glob
import sys
import xml.etree.ElementTree as ET

paths = sorted(glob.glob("docs/diagrams/*.svg"))
if not paths:
    sys.exit("no docs/diagrams/*.svg files")
for path in paths:
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError as error:
        sys.exit(f"{path}: {error}")
    tags = [node.tag.rsplit("}", 1)[-1] for node in root.iter()]
    if "title" not in tags or "desc" not in tags:
        sys.exit(f"{path}: missing <title> or <desc>")
    for node in root.iter():
        tag = node.tag.rsplit("}", 1)[-1]
        if tag in ("script", "foreignObject"):
            sys.exit(f"{path}: forbidden <{tag}>")
        for name, value in node.attrib.items():
            local = name.rsplit("}", 1)[-1].lower()
            if local.startswith("on"):
                sys.exit(f"{path}: forbidden event handler {local}")
            if local == "href" and not value.startswith(("#", "data:")):
                sys.exit(f"{path}: external href")
print(f"PASS diagrams ({len(paths)} SVGs)")
PY
}

resolve_bun() {
    local candidate mise_dir ver_dir
    local -a mise_concrete=() mise_links=() mise_sorted=()

    # Always verify --version because version-manager wrappers on PATH can fail
    # when no default bun version is configured.
    if [[ -n ${LARK_BUN_BIN:-} && -x $LARK_BUN_BIN ]] && "$LARK_BUN_BIN" --version >/dev/null 2>&1; then
        printf '%s\n' "$LARK_BUN_BIN"
        return 0
    fi

    if candidate=$(command -v bun 2>/dev/null) && [[ -x $candidate ]] && "$candidate" --version >/dev/null 2>&1; then
        printf '%s\n' "$candidate"
        return 0
    fi

    mise_dir=${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}
    for candidate in "$mise_dir"/installs/bun/*/bin/bun; do
        [[ -x $candidate ]] || continue
        ver_dir=${candidate%/bin/bun}
        if [[ -L $ver_dir ]]; then
            mise_links+=("$candidate")
        else
            mise_concrete+=("$candidate")
        fi
    done
    if (( ${#mise_concrete[@]} > 0 )); then
        mapfile -t mise_sorted < <(printf '%s\n' "${mise_concrete[@]}" | LC_ALL=C sort -Vr)
        for candidate in "${mise_sorted[@]}"; do
            if "$candidate" --version >/dev/null 2>&1; then
                printf '%s\n' "$candidate"
                return 0
            fi
        done
    fi
    if (( ${#mise_links[@]} > 0 )); then
        mapfile -t mise_sorted < <(printf '%s\n' "${mise_links[@]}" | LC_ALL=C sort -Vr)
        for candidate in "${mise_sorted[@]}"; do
            if "$candidate" --version >/dev/null 2>&1; then
                printf '%s\n' "$candidate"
                return 0
            fi
        done
    fi

    for candidate in "$HOME/.bun/bin/bun" /home/linuxbrew/.linuxbrew/bin/bun /usr/local/bin/bun; do
        if [[ -x $candidate ]] && "$candidate" --version >/dev/null 2>&1; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done

    return 1
}

phase_tear() {
    local bun_bin bun_dir runs rel
    local -a models=()

    if ! bun_bin=$(resolve_bun); then
        if [[ ${LARK_REQUIRE_TEAR:-0} == 1 ]]; then
            printf 'bun is required for Tear model tests (LARK_REQUIRE_TEAR=1)\n' >&2
            return 1
        fi
        printf 'SKIP tear models (install bun to enable)\n'
        return 0
    fi

    while IFS= read -r rel; do
        [[ $rel == src/opencode_brain.tear.ts ]] && continue
        models+=("$rel")
    done < <(cd brain && find src -type f -name '*.tear.ts' | LC_ALL=C sort)

    if (( ${#models[@]} == 0 )); then
        printf 'no Tear models found under brain/src\n' >&2
        return 1
    fi

    runs=${LARK_TEAR_RUNS:-40}
    bun_dir=$(cd -- "$(dirname -- "$bun_bin")" && pwd) || return 1
    (
        cd brain &&
            PATH="$bun_dir:$PATH" ./node_modules/.bin/tear test "${models[@]}" --runs "$runs"
    ) || return $?
    printf 'PASS tear models (%d suites, %s runs each)\n' "${#models[@]}" "$runs"
}
