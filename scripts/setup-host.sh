#!/usr/bin/env bash
set -euo pipefail
umask 077

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/lib/fetch.sh
source "$REPO_DIR/scripts/lib/fetch.sh"
config=${XDG_CONFIG_HOME:-$HOME/.config}
data_home=${XDG_DATA_HOME:-$HOME/.local/share}
data=$data_home/lark
units=$config/systemd/user
env_file=$config/lark/lark.env
models_only=false
usage() {
    printf '%s\n' 'Usage: setup-host.sh' \
        '       setup-host.sh --models-only  # Silero v6.3 and Smart Turn v3.2; no service changes' \
        'The library planner keeps 20% of the data volume free (see lark status and' \
        'lark library --plan); run lark library --download --build to provision it.' \
        'Speech runs locally via Hex STT (hex service --embedded, parakeet_unified_en)' \
        'and Gradium Phonon TTS (ptts-openai-server, phonon-31m-en).'
}
while (($#)); do
    case "$1" in
        --models-only) models_only=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
done

resolve_blood() {
    local candidate
    if [[ -n ${LARK_BLOOD_BIN:-} && -x $LARK_BLOOD_BIN ]]; then
        printf '%s\n' "$LARK_BLOOD_BIN"
        return 0
    fi
    if candidate=$(command -v blood 2>/dev/null); then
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

for cmd in curl sha256sum tar; do
    command -v "$cmd" >/dev/null || { echo "Install $cmd before running setup." >&2; exit 1; }
done
if ! "$models_only"; then
    for cmd in python3 systemctl ffmpeg; do
        command -v "$cmd" >/dev/null || { echo "Install $cmd before running setup." >&2; exit 1; }
    done
    blood_bin=$(resolve_blood) || { echo "Install Blood (~/.blood/bin/blood) before running setup." >&2; exit 1; }
    systemctl --user show-environment >/dev/null
fi

install_model() (
    local name=$1 url=$2 checksum=$3 label=$4
    local models="$data/stt-models" destination
    destination="$models/$name"
    if [[ -f "$destination" ]] && verify_sha256 "$checksum" "$destination"; then
        return 0
    fi
    mkdir -p -- "$models"
    if ! download_verified "$url" "$destination" "$checksum"; then
        printf '%s failed SHA-256 verification.\n' "$label" >&2
        return 1
    fi
)

while IFS='|' read -r name url checksum label; do
    install_model "$name" "$url" "$checksum" "$label"
done <<'EOF'
silero_vad_v6.3.onnx|https://raw.githubusercontent.com/snakers4/silero-vad/v6.3/src/silero_vad/data/silero_vad.onnx|f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31|Silero v6.3 model
smart-turn-v3.2-gpu.onnx|https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/f766f81d3cfdf7737ac64aad813d91bbfd56bf93/smart-turn-v3.2-gpu.onnx|ab8dc64b88713f90b571c15b714bd1330e6c883cad8763dacf65c9376dc539be|Smart Turn v3.2 fp32 model
EOF
if "$models_only"; then
    exit 0
fi

install_deltachat_rpc() (
    local version=v2.69.0
    local bin_dir="$data/bin" dest="$data/bin/deltachat-rpc-server" arch checksum url
    case $(uname -m) in
        x86_64)
            arch=x86_64-linux
            checksum=db1a2c08375c9c2e73c8d6009cc99094e642722a41d06370cdb4dc680247eaa0
            ;;
        *)
            printf 'Unsupported architecture %s for deltachat-rpc-server.\n' "$(uname -m)" >&2
            return 1
            ;;
    esac
    if [[ -x "$dest" ]] && verify_sha256 "$checksum" "$dest"; then
        return 0
    fi
    install -d -m 700 -- "$bin_dir"
    url="https://github.com/chatmail/core/releases/download/$version/deltachat-rpc-server-$arch"
    if ! download_verified "$url" "$dest" "$checksum"; then
        printf 'deltachat-rpc-server failed SHA-256 verification.\n' >&2
        return 1
    fi
    chmod 700 -- "$dest"
)
install_deltachat_rpc

# Build native Blood daemon (`larkd`) and operator CLI / TUI (`lark`).
mkdir -p -- "$REPO_DIR/blood/bin" "$data/bin" "$data/lib" "$units" "$config/lark"
(
    cd "$REPO_DIR/blood"
    unset CC
    "$blood_bin" build lark_daemon.main -o "$REPO_DIR/blood/bin/larkd"
    "$blood_bin" build lark_cli.main -o "$REPO_DIR/blood/bin/lark"
)
install -m 700 "$REPO_DIR/blood/bin/larkd" "$data/bin/larkd.new"
mv -f "$data/bin/larkd.new" "$data/bin/larkd"
install -m 755 "$REPO_DIR/blood/bin/lark" "$data/bin/lark.new"
mv -f "$data/bin/lark.new" "$data/bin/lark"

wrap="$data/lark"
ln -sfn -- "$REPO_DIR/scripts/lark" "$wrap"
python3 "$REPO_DIR/scripts/setup/lark_env.py" "$env_file"
python3 "$REPO_DIR/scripts/setup/systemd_units.py" "$REPO_DIR" "$data_home" \
    "$data/bin/larkd" "$units" "$env_file"

systemctl --user daemon-reload
systemctl --user enable lark.service
systemctl --user restart lark.service

wait_for_service() {
    local health_url="http://127.0.0.1:${LARK_PORT:-8765}/health"
    local attempt
    for ((attempt = 0; attempt < 40; attempt++)); do
        if systemctl --user is-active --quiet lark.service &&
            curl --fail --silent --max-time 2 "$health_url" >/dev/null 2>&1; then
            return 0
        fi
        sleep 0.5
    done
    printf 'lark.service did not become ready at %s within 20s.\n' "$health_url" >&2
    if ! journalctl --user -u lark.service -n 50 --no-pager >&2; then
        printf 'Could not read user journal.\n' >&2
    fi
    return 1
}
wait_for_service

printf '%s\n' 'Default voices: Juniper (juniper); Sterling (sterling) for storytelling.'
printf '%s\n' 'Speech runs locally via Hex STT (parakeet_unified_en) and Gradium Phonon TTS (ptts-openai-server).'
printf '%s\n' 'lark.service runs the native Blood host (larkd: terminals, speech, companions, Delta Chat, LLM, HTTP/SSE).'
printf 'Configure firmware/sdkconfig.local as shown in README.md. The Lark token is in %s.\n' "$env_file"
