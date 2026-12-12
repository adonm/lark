#!/usr/bin/env bash
set -euo pipefail
umask 077
if [[ $# != 2 || ! -d $1 ]]; then
    printf 'Usage: build-parakeet.sh EXISTING_BUILD_DIR MODEL_DIR\n' >&2
    exit 2
fi
build=$1
models=$2
model=parakeet-unified-en-0.6b-Q8_0.gguf
model_sha=4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795
model_rev=843b1b175ace04f5a89d379c79e2518c0d065b25
source_sha=2549f11a50447b95db742844b0c1f7c9eb4a9fa9408aa23ff800e34aa7a1a8a2
source_rev=fcdf11ce393741db1bf7a84c9d3b6d74c6684866
# Bump when the CMake flags or patches below change; a stale cache is rebuilt.
cache_rev=2

# shellcheck source=scripts/lib/fetch.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/lib/fetch.sh"

if [[ -f $build/cache-rev && $(<"$build/cache-rev") == "$cache_rev-$source_rev" &&
    -f $build/native/lib/libtranscribe.a ]] &&
    (cd -- "$build/native" && sha256sum --check --status SHA256SUMS); then
    printf 'STT native bridge up to date (%s)\n' "$build/native"
else
    command -v glslc >/dev/null || {
        printf 'glslc is required on PATH for Parakeet Vulkan shader compilation.\n' >&2
        exit 1
    }

    # shellcheck source=scripts/lib/spirv.sh
    source "$(dirname -- "${BASH_SOURCE[0]}")/lib/spirv.sh"
    if ! use_spirv_headers; then
        printf 'SPIRV-HeadersConfig.cmake not found (install spirv-headers or set CMAKE_PREFIX_PATH).\n' >&2
        exit 1
    fi

    rm -rf -- "$build/source" "$build/build" "$build/native" "$build/cache-rev"
    if ! [[ -f $build/source.tar.gz ]] || ! verify_sha256 "$source_sha" "$build/source.tar.gz"; then
        rm -f -- "$build/source.tar.gz"
        if ! download_verified "https://codeload.github.com/handy-computer/transcribe.cpp/tar.gz/$source_rev" \
            "$build/source.tar.gz" "$source_sha"; then
            printf 'transcribe.cpp source archive failed SHA-256 verification.\n' >&2
            exit 1
        fi
    fi
    mkdir -- "$build/source"
    tar -xzf "$build/source.tar.gz" -C "$build/source" --strip-components=1
    cmake -S "$build/source" -B "$build/build" -G Ninja -DCMAKE_BUILD_TYPE=Release \
        -DTRANSCRIBE_BUILD_TESTS=OFF -DTRANSCRIBE_BUILD_EXAMPLES=OFF -DTRANSCRIBE_BUILD_SHARED=OFF \
        -DTRANSCRIBE_USE_SYSTEM_BLAS=OFF -DTRANSCRIBE_VULKAN=ON -DGGML_NATIVE=OFF -DGGML_CCACHE=OFF \
        -DGGML_VULKAN_SHADER_TYPES=f32,f16,q8_0,q5_0 -DGGML_VULKAN_MUL_MAT_ID=OFF
    cmake --build "$build/build" --parallel 4
    cmake --install "$build/build" --prefix "$build/native"
    (cd -- "$build/native"; sha256sum lib/*.a > SHA256SUMS)
    printf '%s' "$cache_rev-$source_rev" > "$build/cache-rev"
fi

mkdir -p -- "$models"
if [[ -f $models/$model ]] && verify_sha256 "$model_sha" "$models/$model"; then
    exit 0
fi
stage=$(mktemp -d "$models/.$model.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
if ! download_verified "https://huggingface.co/handy-computer/parakeet-unified-en-0.6b-gguf/resolve/$model_rev/$model?download=true" \
    "$stage/$model" "$model_sha"; then
    printf 'Parakeet Unified EN 0.6B model failed SHA-256 verification.\n' >&2
    exit 1
fi
mv -fT -- "$stage/$model" "$models/$model"
