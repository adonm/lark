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
                crates/lark_ui/ \
                crates/lark_db/ \
                crates/lark_onnx/ \
                crates/lark_server/src/edge/ \
                crates/lark_server/src/llm/ \
                crates/lark_server/src/core/ \
                crates/lark_server/src/http/ \
                crates/lark_cli/ &&
            "$blood_bin" test --dev crates/lark_server/src/daemon/ &&
            mkdir -p bin &&
            "$blood_bin" build --opt 3 --lto thin lark_daemon.main -o bin/larkd &&
            "$blood_bin" build lark_cli.main -o bin/lark
    ) || return $?
    # Also type-check, unit-test, and run all firmware C + PBT suites linked against native Blood `liblark_fw`.
    local fw_ws="$host_tests/blood-fw-ws"
    mkdir -p "$fw_ws/lark_ui/src" "$fw_ws/lark_fw/src" "$fw_ws/bin"
    printf 'Workspace {\n    members: ["lark_ui", "lark_fw"]\n}\n' >"$fw_ws/workspace.blood"
    cp -f blood/crates/lark_ui/package.blood "$fw_ws/lark_ui/package.blood"
    cp -f blood/crates/lark_ui/src/*.blood "$fw_ws/lark_ui/src/"
    cp -f firmware/blood_fw/package.blood "$fw_ws/lark_fw/package.blood"
    cp -f firmware/blood_fw/src/*.blood "$fw_ws/lark_fw/src/"
    (
        cd "$fw_ws" &&
            unset CC &&
            "$blood_bin" check &&
            "$blood_bin" test --release lark_fw/ &&
            "$blood_bin" build lark_fw --emit staticlib \
                --emit-header "$fw_ws/lark_fw_blood.h" \
                -o "$fw_ws/liblark_fw_host.a"
    ) || return $?
    local fw_cc fw_entry fw_sources fw_bin
    local -a fw_srcs
    fw_cc=$(resolve_asan_cc) || return 1
    cat >"$fw_ws/hal_stub.c" <<'EOF'
#include <stdint.h>
int64_t lark_esp_hal_uptime_us(void) { return 0; }
void lark_esp_hal_log_boot(uint32_t a, uint32_t b, uint32_t c, uint32_t d) { (void)a; (void)b; (void)c; (void)d; }
EOF
    local -a fw_suites=(
        "firmware/tests/touch_gesture_test.c firmware/main/touch_gesture.c|touch_gesture"
        "firmware/tests/proto_test.c|proto"
        "firmware/tests/net_logic_test.c|net_logic"
        "firmware/tests/telemetry_logic_test.c|telemetry_logic"
        "firmware/tests/audio_logic_test.c|audio_logic"
        "firmware/tests/debug_parse_test.c|debug_parse"
        "firmware/tests/peripherals_logic_test.c|peripherals_logic"
        "firmware/tests/frame_test.c firmware/main/frame.c|frame"
        "firmware/tests/gfx_test.c firmware/main/gfx.c|gfx"
        "firmware/tests/display_logic_test.c|display_logic"
        "firmware/tests/pbt_test.c firmware/main/frame.c firmware/main/touch_gesture.c|pbt"
    )
    for fw_entry in "${fw_suites[@]}"; do
        IFS='|' read -r fw_sources fw_bin <<<"$fw_entry"
        read -r -a fw_srcs <<<"$fw_sources"
        "$fw_cc" -std=c11 -Wall -Wextra -Werror -DLARK_BLOOD_FW=1 \
            -I "$fw_ws" -I firmware/main \
            "${fw_srcs[@]}" "$fw_ws/hal_stub.c" "$fw_ws/liblark_fw_host.a" \
            -lpthread -ldl -lm -o "$fw_ws/bin/$fw_bin" || return $?
        "$fw_ws/bin/$fw_bin" >/dev/null || return $?
    done
    printf 'PASS blood firmware staticlib verified against all 11 host C + PBT suites\n'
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
        "firmware/tests/anim_logic_test.c|anim_logic"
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

ensure_lark_cli() {
    local cli_bin="blood/bin/lark" blood_bin
    if [[ -x $cli_bin ]]; then
        printf '%s\n' "$cli_bin"
        return 0
    fi
    blood_bin=$(resolve_blood) || return 1
    mkdir -p blood/bin
    (cd blood && unset CC && "$blood_bin" build lark_cli.main -o bin/lark) || return $?
    printf '%s\n' "$cli_bin"
}

phase_diagrams() {
    local cli_bin
    cli_bin=$(ensure_lark_cli) || {
        printf 'SKIP diagrams (blood/bin/lark not built and blood not installed)\n'
        return 0
    }
    "$cli_bin" check-diagrams docs/diagrams
}

phase_shims() {
    local cli_bin
    cli_bin=$(ensure_lark_cli) || {
        printf 'SKIP policy lint (blood/bin/lark not built and blood not installed)\n'
        return 0
    }
    "$cli_bin" check-repo --shims-only .
}

phase_repo_checks() {
    local cli_bin
    cli_bin=$(ensure_lark_cli) || {
        printf 'SKIP repo checks (blood/bin/lark not built and blood not installed)\n'
        return 0
    }
    "$cli_bin" check-repo .
}
