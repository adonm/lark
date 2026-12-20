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
