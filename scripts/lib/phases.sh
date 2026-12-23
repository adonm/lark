# shellcheck shell=bash
# Gate phases shared by scripts/check.sh and scripts/check-fast.sh.
host_tests=$(mktemp -d "${TMPDIR:-/tmp}/lark-check.XXXXXXXX")
trap 'rm -rf -- "$host_tests"' EXIT

resolve_asan_cc() {
    local candidate resolved probe_src probe_bin
    local -a candidates=()
    if [[ -n ${CC:-} ]]; then
        candidates+=("$CC")
    fi
    candidates+=(gcc /home/linuxbrew/.linuxbrew/bin/gcc-16 clang)

    probe_src="$host_tests/.asan-probe.c"
    probe_bin="$host_tests/.asan-probe"
    printf 'int main(void){return 0;}\n' >"$probe_src"

    for candidate in "${candidates[@]}"; do
        if [[ -f $candidate && -x $candidate ]]; then
            resolved=$candidate
        elif resolved=$(command -v -- "$candidate" 2>/dev/null) && [[ -f $resolved && -x $resolved ]]; then
            :
        else
            continue
        fi
        rm -f -- "$probe_bin"
        if "$resolved" -std=c11 -fsanitize=address,undefined -fno-sanitize-recover=all -fno-pie -no-pie \
            "$probe_src" -o "$probe_bin" >/dev/null 2>&1 &&
            "$probe_bin" >/dev/null 2>&1; then
            rm -f -- "$probe_src" "$probe_bin"
            printf '%s\n' "$resolved"
            return 0
        fi
    done

    rm -f -- "$probe_src" "$probe_bin"
    printf 'no ASan/UBSan-capable C compiler found (tried: %s)\n' "${candidates[*]}" >&2
    return 1
}

resolve_blood() {
    local candidate
    if [[ -n ${LARK_BLOOD_BIN:-} && -x $LARK_BLOOD_BIN ]]; then
        printf '%s\n' "$LARK_BLOOD_BIN"
        return 0
    fi
    if candidate=$(command -v blood 2>/dev/null) && [[ -x $candidate ]]; then
        printf '%s\n' "$candidate"
        return 0
    fi
    for candidate in "$HOME/.blood/bin/blood" "$HOME/.local/blood/blood"; do
        if [[ -x $candidate ]]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    return 1
}

phase_shell() {
    local script
    for script in scripts/*.sh scripts/lib/*.sh scripts/lark; do
        bash -n "$script" || return $?
    done
    if command -v shellcheck >/dev/null; then
        shellcheck -x scripts/*.sh scripts/lib/*.sh scripts/lark || return $?
    fi
    printf 'PASS shell checks\n'
}

phase_web_check() {
    if command -v node >/dev/null 2>&1; then
        node --check web/remote/app.js || return $?
        if [[ -f web/remote-ui/remote.test.mjs ]]; then
            node --check web/remote-ui/remote.test.mjs || return $?
        fi
        printf 'PASS web syntax\n'
    else
        printf 'SKIP web syntax (node not installed)\n'
    fi
}

phase_blood() {
    local blood_bin
    if ! blood_bin=$(resolve_blood); then
        if [[ ${LARK_REQUIRE_BLOOD:-0} == 1 ]]; then
            printf 'blood is required for Blood host checks (LARK_REQUIRE_BLOOD=1)\n' >&2
            return 1
        fi
        printf 'SKIP blood checks (install blood to enable)\n'
        return 0
    fi
    (
        cd blood &&
            unset CC &&
            "$blood_bin" load . &&
            "$blood_bin" check &&
            "$blood_bin" test --release \
                crates/lark_proto/ \
                crates/lark_dsp/ \
                crates/lark_pixel/ \
                crates/lark_db/ \
                crates/lark_library/ \
                crates/lark_onnx/ \
                crates/lark_edge/ \
                crates/lark_llm/ \
                crates/lark_core/ \
                crates/lark_http/ \
                crates/lark_cli/ &&
            "$blood_bin" test --dev crates/lark_daemon/ &&
            mkdir -p bin &&
            "$blood_bin" build lark_daemon.main -o bin/larkd &&
            "$blood_bin" build lark_cli.main -o bin/lark
    ) || return $?
    printf 'PASS blood check, tests, and native builds\n'
}

phase_python() { python3 -m unittest discover -s scripts/tests; }

phase_c_host() {
    local cc entry sources binary
    local -a host_cc srcs
    cc=$(resolve_asan_cc) || return 1
    host_cc=("$cc" -std=c11 -Wall -Wextra -Werror -I firmware/main "-fsanitize=address,undefined"
             -fno-sanitize-recover=all -fno-pie -no-pie)
    local -a single=(
        "firmware/tests/touch_gesture_test.c firmware/main/touch_gesture.c|touch_gesture"
        "firmware/tests/proto_test.c|proto"
        "firmware/tests/wake_gate_test.c|wake_gate"
        "firmware/tests/net_logic_test.c|net_logic"
        "firmware/tests/telemetry_logic_test.c|telemetry_logic"
        "firmware/tests/audio_logic_test.c|audio_logic"
        "firmware/tests/debug_parse_test.c|debug_parse"
        "firmware/tests/peripherals_logic_test.c|peripherals_logic"
    )
    for entry in "${single[@]}"; do
        IFS='|' read -r sources binary <<<"$entry"
        read -r -a srcs <<<"$sources"
        "${host_cc[@]}" "${srcs[@]}" -o "$host_tests/$binary" || return $?
        "$host_tests/$binary" || return $?
    done
    printf 'PASS host gesture, protocol, gate, net, telemetry, audio and parse tests (%s)\n' "$cc"

    local board
    local -a flags=()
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
            "${host_cc[@]}" "${flags[@]}" "${srcs[@]}" -o "$host_tests/$binary" || return $?
            "$host_tests/$binary" || return $?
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
