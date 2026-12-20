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
        'STT runs locally via Hex (hex service --embedded, parakeet_unified_en);' \
        'TTS (Grok) uses your signed-in OpenCode OAuth session or an optional' \
        'OPENCODE_API_KEY in ~/.config/lark/lark.env.'
}
while (($#)); do
    case "$1" in
        --models-only) models_only=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
done

for cmd in curl sha256sum tar; do
    command -v "$cmd" >/dev/null || { echo "Install $cmd before running setup." >&2; exit 1; }
done
if ! "$models_only"; then
    # shellcheck source=scripts/go-bin.sh
    source "$REPO_DIR/scripts/go-bin.sh"
    resolve_go >/dev/null
    for cmd in gcc node npm python3 systemctl ffmpeg; do
        command -v "$cmd" >/dev/null || { echo "Install $cmd before running setup." >&2; exit 1; }
    done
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

lark_bin="$data/lark-edge"
library_bin="$data/lark-library"
build_tmp=$(mktemp "$lark_bin.XXXXXXXX")
library_tmp=$(mktemp "$library_bin.XXXXXXXX")
trap 'rm -f -- "$build_tmp" "$library_tmp"' EXIT
# shellcheck source=scripts/build-lark.sh
source "$REPO_DIR/scripts/build-lark.sh"
lark_build "$build_tmp" "$library_tmp"
mv -f -- "$build_tmp" "$lark_bin"
mv -f -- "$library_tmp" "$library_bin"
rm -f -- "$data/lark-ops"
trap - EXIT

(cd "$REPO_DIR/brain" && npm ci --no-audit --no-fund)
# Song recognition is a pinned MIT WASM package, not a system binary.
(cd "$REPO_DIR/brain" && node -e 'require.resolve("shazamio-core")') ||
    { echo 'shazamio-core is missing; song recognition will be unavailable.' >&2; exit 1; }

mkdir -p -- "$units" "$config/lark"
wrap="$data/lark"
ln -sfn -- "$REPO_DIR/scripts/lark" "$wrap"
python3 "$REPO_DIR/scripts/setup/lark_env.py" "$env_file"
node_bin=$(type -P node)
python3 "$REPO_DIR/scripts/setup/systemd_units.py" "$REPO_DIR" "$data_home" \
    "$lark_bin" "$node_bin" "$units" "$env_file"
systemctl --user daemon-reload
systemctl --user enable lark-edge.service lark-brain.service
systemctl --user restart lark-edge.service lark-brain.service

wait_for_services() {
    local health_url="http://127.0.0.1:${LARK_PORT:-8765}/health"
    local attempt
    for ((attempt = 0; attempt < 30; attempt++)); do
        if systemctl --user is-active --quiet lark-edge.service lark-brain.service &&
            curl --fail --silent --max-time 2 "$health_url" >/dev/null 2>&1; then
            return 0
        fi
        sleep 0.5
    done
    printf 'Services did not become ready at %s within 15s.\n' "$health_url" >&2
    if ! journalctl --user -u lark-edge.service -u lark-brain.service -n 40 --no-pager >&2; then
        printf 'Could not read user journal.\n' >&2
    fi
    return 1
}
wait_for_services

printf '%s\n' 'Default voices: Eve (eve); Orion (orion) for storytelling.'
printf '%s\n' 'STT runs locally via Hex (parakeet_unified_en); TTS uses OpenCode Console (Grok TTS) via your OpenCode OAuth login or optional OPENCODE_API_KEY in lark.env.'
printf '%s\n' 'lark-edge owns terminals and local endpointing; lark-brain owns companions, Delta Chat, and OpenCode.'
printf 'Configure firmware/sdkconfig.local as shown in README.md. The Lark token is in %s.\n' "$env_file"
