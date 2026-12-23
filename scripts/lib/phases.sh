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
            "$blood_bin" lint crates/ &&
            "$blood_bin" test --release \
                crates/lark_proto/ \
                crates/lark_dsp/ \
                crates/lark_pixel/ \
                crates/lark_db/ \
                crates/lark_onnx/ \
                crates/lark_edge/ \
                crates/lark_llm/ \
                crates/lark_core/ \
                crates/lark_http/ \
                crates/lark_cli/ &&
            "$blood_bin" test --dev crates/lark_daemon/ &&
            mkdir -p bin &&
            "$blood_bin" build --opt 3 --lto thin lark_daemon.main -o bin/larkd &&
            "$blood_bin" build lark_cli.main -o bin/lark
    ) || return $?
    printf 'PASS blood check, tests, and native builds\n'
}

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

    local -a board_tests=(
        "firmware/tests/frame_test.c firmware/main/frame.c|frame"
        "firmware/tests/gfx_test.c firmware/main/gfx.c|gfx"
        "firmware/tests/display_logic_test.c|display_logic"
        "firmware/tests/pbt_test.c firmware/main/frame.c firmware/main/touch_gesture.c|pbt"
    )
    printf 'Host frame and graphics tests (vocat)\n'
    for entry in "${board_tests[@]}"; do
        IFS='|' read -r sources binary <<<"$entry"
        read -r -a srcs <<<"$sources"
        "${host_cc[@]}" "${srcs[@]}" -o "$host_tests/$binary" || return $?
        "$host_tests/$binary" || return $?
    done
}

phase_diagrams() {
    local cli_bin="blood/bin/lark" blood_bin
    if [[ ! -x $cli_bin ]]; then
        blood_bin=$(resolve_blood) || {
            printf 'SKIP diagrams (blood/bin/lark not built and blood not installed)\n'
            return 0
        }
        mkdir -p blood/bin
        (cd blood && unset CC && "$blood_bin" build lark_cli.main -o bin/lark) || return $?
    fi
    "$cli_bin" check-diagrams docs/diagrams
}

phase_doc_sync() {
    local crate msg name help_out subcmd
    # 1. Every workspace crate in blood/workspace.blood must be documented in ARCHITECTURE.md.
    while IFS= read -r crate; do
        [[ -n $crate ]] || continue
        if ! grep -Fq "$crate" ARCHITECTURE.md; then
            printf 'doc-sync: crate %s in blood/workspace.blood is missing from ARCHITECTURE.md\n' "$crate" >&2
            return 1
        fi
    done < <(grep -oE 'crates/lark_[a-z0-9_]+' blood/workspace.blood | sort -u)

    # 2. Every MSG_<NAME> wire constant in lark_proto must be documented in docs/protocol.md.
    while IFS= read -r msg; do
        [[ -n $msg ]] || continue
        name=${msg#MSG_}
        if ! grep -Fq "$name" docs/protocol.md; then
            printf 'doc-sync: wire message %s (%s) is missing from docs/protocol.md\n' "$msg" "$name" >&2
            return 1
        fi
    done < <(grep -oE 'MSG_[A-Z0-9_]+' blood/crates/lark_proto/src/lib.blood | sort -u)

    # 3. Every `lark <subcmd>` in README.md Operator commands must appear in `blood/bin/lark --help`
    #    (excluding `deploy`, which is a host wrapper in scripts/lark).
    if [[ -x blood/bin/lark ]]; then
        help_out=$(blood/bin/lark --help) || return $?
        while IFS= read -r subcmd; do
            [[ -n $subcmd && $subcmd != deploy ]] || continue
            if ! grep -Fq "$subcmd" <<<"$help_out"; then
                printf 'doc-sync: README command "lark %s" is missing from "lark --help"\n' "$subcmd" >&2
                return 1
            fi
        done < <(sed -n '/^## Operator commands/,/^## /p' README.md | grep -oE '^\| `lark [a-z0-9-]+' | awk '{print $3}' | sort -u)
    fi

    printf 'PASS doc-sync (workspace crates, wire messages, CLI help)\n'
}
