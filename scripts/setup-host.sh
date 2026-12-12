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
pin_gpu=false
models_only=false
usage() {
    printf '%s\n' 'Usage: setup-host.sh [--gpu-index INDEX]' \
        '       setup-host.sh --models-only  # Supertonic 3, Silero v6.3, and Smart Turn v3.2; no service changes' \
        'The library planner keeps 20% of the data volume free (see lark status and' \
        'lark library --plan); run lark library --download --build to provision it.' \
        'Run vulkaninfo --summary to find the intended Vulkan GPU index.'
}
while (($#)); do
    case "$1:${2-}" in
        --gpu-index:*)
            [[ ${2-} =~ ^[0-9]+$ ]] || { usage >&2; exit 2; }
            pin_gpu=$2; shift 2 ;;
        --models-only:*) models_only=true; shift ;;
        -h:*|--help:*) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
done

if "$models_only" && [[ $pin_gpu != false ]]; then
    usage >&2
    exit 2
fi
for cmd in curl sha256sum tar; do
    command -v "$cmd" >/dev/null || { echo "Install $cmd before running setup." >&2; exit 1; }
done
if ! "$models_only"; then
    # shellcheck source=scripts/go-bin.sh
    source "$REPO_DIR/scripts/go-bin.sh"
    GO_BIN=$(resolve_go)
    for cmd in gcc c++ cmake glslc ninja node npm python3 systemctl ffmpeg; do
        command -v "$cmd" >/dev/null || { echo "Install $cmd before running setup." >&2; exit 1; }
    done
    # shellcheck source=scripts/lib/spirv.sh
    source "$REPO_DIR/scripts/lib/spirv.sh"
    if ! use_spirv_headers; then
        echo "Install SPIRV-Headers (or set CMAKE_PREFIX_PATH) before running setup." >&2
        exit 1
    fi
    systemctl --user show-environment >/dev/null
fi

install_supertonic() (
    local name=supertonic-3-fp32
    local sherpa_pack=sherpa-onnx-supertonic-3-tts-int8-2026-05-11
    local sherpa_sha=82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427
    local hf_rev=3cadd1ee6394adea1bd021217a0e650ede09a323
    local models="$data/tts-models" destination stage archive out
    destination="$models/$name"
    if [[ -s "$destination/duration_predictor.onnx" && -s "$destination/text_encoder.onnx" &&
        -s "$destination/vector_estimator.onnx" && -s "$destination/vocoder.onnx" &&
        -s "$destination/tts.json" && -s "$destination/unicode_indexer.bin" && -s "$destination/voice.bin" ]]; then
        return 0
    fi
    if [[ -e "$destination" || -L "$destination" ]]; then
        printf 'Move the incomplete Supertonic 3 FP32 model at %s aside before running setup.\n' "$destination" >&2
        return 1
    fi
    mkdir -p -- "$models"
    stage=$(mktemp -d "$models/.$name.XXXXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    out="$stage/$name"
    mkdir -p -- "$out"
    # Extract binary voice styles and unicode indexer from the sherpa-onnx pack,
    # then pull the unquantized FP32 ONNX weights from Supertone/supertonic-3.
    if [[ -s "$models/$sherpa_pack/tts.json" && -s "$models/$sherpa_pack/unicode_indexer.bin" && -s "$models/$sherpa_pack/voice.bin" ]]; then
        cp -- "$models/$sherpa_pack/tts.json" "$models/$sherpa_pack/unicode_indexer.bin" "$models/$sherpa_pack/voice.bin" "$out/"
    else
        archive="$stage/$sherpa_pack.tar.bz2"
        if ! download_verified \
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/$sherpa_pack.tar.bz2" \
            "$archive" "$sherpa_sha"; then
            printf 'Supertonic 3 metadata archive failed SHA-256 verification.\n' >&2
            return 1
        fi
        tar -xjf "$archive" -C "$stage" "$sherpa_pack/tts.json" "$sherpa_pack/unicode_indexer.bin" "$sherpa_pack/voice.bin"
        mv -- "$stage/$sherpa_pack/tts.json" "$stage/$sherpa_pack/unicode_indexer.bin" "$stage/$sherpa_pack/voice.bin" "$out/"
    fi
    while IFS='|' read -r file checksum; do
        if ! download_verified \
            "https://huggingface.co/Supertone/supertonic-3/resolve/$hf_rev/onnx/$file?download=true" \
            "$out/$file" "$checksum"; then
            printf 'Supertonic 3 FP32 %s failed SHA-256 verification.\n' "$file" >&2
            return 1
        fi
    done <<'MODELS'
duration_predictor.onnx|c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db
text_encoder.onnx|c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff
vector_estimator.onnx|883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c
vocoder.onnx|085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba
MODELS
    mv -nT -- "$out" "$destination"
)
install_supertonic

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
    local bin_dir="$data/bin" dest="$data/bin/deltachat-rpc-server" arch checksum url staged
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
    staged=$(mktemp "$bin_dir/.dc-rpc.XXXXXXXX")
    trap 'rm -f -- "$staged"' EXIT
    url="https://github.com/chatmail/core/releases/download/$version/deltachat-rpc-server-$arch"
    curl --fail --silent --show-error --location --output "$staged" "$url"
    if ! verify_sha256 "$checksum" "$staged"; then
        printf 'deltachat-rpc-server failed SHA-256 verification.\n' >&2
        return 1
    fi
    chmod 700 -- "$staged"
    mv -fT -- "$staged" "$dest"
)
install_deltachat_rpc

lark_bin="$data/lark-edge"
library_bin="$data/lark-library"
ops_bin="$data/lark-ops"
build_tmp=$(mktemp "$lark_bin.XXXXXXXX")
library_tmp=$(mktemp "$library_bin.XXXXXXXX")
ops_tmp=$(mktemp "$ops_bin.XXXXXXXX")
trap 'rm -f -- "$build_tmp" "$library_tmp" "$ops_tmp"' EXIT
# shellcheck source=scripts/build-lark.sh
source "$REPO_DIR/scripts/build-lark.sh"
lark_build "$build_tmp" "$library_tmp" "$ops_tmp"
mv -f -- "$build_tmp" "$lark_bin"
mv -f -- "$library_tmp" "$library_bin"
mv -f -- "$ops_tmp" "$ops_bin"
trap - EXIT

(cd "$REPO_DIR/brain" && npm ci --no-audit --no-fund)
# Song recognition is a pinned MIT WASM package, not a system binary.
(cd "$REPO_DIR/brain" && node -e 'require.resolve("shazamio-core")') ||
    { echo 'shazamio-core is missing; song recognition will be unavailable.' >&2; exit 1; }

mkdir -p -- "$units" "$config/lark"
wrap="$data/lark"
ln -sfn -- "$REPO_DIR/scripts/lark" "$wrap"
python3 "$REPO_DIR/scripts/setup/lark_env.py" "$env_file" "$pin_gpu"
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

printf '%s\n' 'Default voices: Sunny (f2); Story (m5) for storytelling.'
printf '%s\n' 'lark-edge owns terminals and speech models; lark-brain owns companions, Delta Chat, and OpenCode.'
printf 'Configure firmware/sdkconfig.local as shown in README.md. The Lark token is in %s.\n' "$env_file"
