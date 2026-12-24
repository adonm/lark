#!/usr/bin/env bash
set -euo pipefail

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
firmware=$(cd -- "$scripts/../firmware" && pwd -P)
force=false
for arg in "$@"; do
    case $arg in
        vocat) ;;
        --force) force=true ;;
        -h|--help)
            printf 'Usage: %s [--force]\n' "$0"
            exit 0
            ;;
        *)
            printf 'Usage: %s [--force]\n' "$0" >&2
            exit 2
            ;;
    esac
done
if [[ ! -f "$firmware/sdkconfig.local" ]]; then
    echo "Copy firmware/sdkconfig.local.example to firmware/sdkconfig.local and fill in your credentials." >&2
    exit 1
fi
idf_image=docker.io/espressif/idf:release-v5.5
# Incremental builds reuse ccache across runs; the managed components and
# build/ directory already live in the repo tree.
ccache_dir=${XDG_CACHE_HOME:-$HOME/.cache}/lark-ccache

if command -v podman >/dev/null 2>&1; then
    runtime=(podman)
    run_user=(--user 0)
    ccache_mount=/root/.ccache
    run_env=()
elif command -v docker >/dev/null 2>&1; then
    runtime=(docker)
    run_user=(--user "$(id -u):$(id -g)")
    ccache_mount=/tmp/.ccache
    run_env=(--env HOME=/tmp)
elif command -v host-spawn >/dev/null 2>&1; then
    runtime=(host-spawn podman)
    run_user=(--user 0)
    ccache_mount=/root/.ccache
    run_env=()
else
    echo "Podman or Docker is required to build the firmware." >&2
    exit 1
fi

# Everything that changes the image: tracked board sources and config, any
# new unignored source, the local credentials, any generated native Blood
# firmware staticlib, and this recipe. Generated directories (managed_components,
# build) are ignored by git and stay out.
maybe_build_blood_fw() {
    local blood_esp esp_bin lib
    if [[ ${LARK_SKIP_BLOOD_FW:-0} == 1 ]]; then
        return 0
    fi
    blood_esp=${BLOOD_ESP_BIN:-"$HOME/dev/blood/bin/blood-esp"}
    esp_bin=${ESP_CLANG_BIN:-"$(find "$HOME/.espressif/tools/esp-clang" -maxdepth 3 -type d -name bin 2>/dev/null | head -n 1)"}
    if [[ ! -x "$blood_esp" || -z "$esp_bin" || ! -x "$esp_bin/clang" ]]; then
        return 0
    fi
    lib="$firmware/main/blood_gen/liblark_fw.a"
    local ui_newer=false
    if [[ -f "$lib" ]]; then
        if [[ -n $(find "$firmware/../blood/crates/lark_ui" -type f -newer "$lib" -print -quit 2>/dev/null) ]]; then
            ui_newer=true
        fi
    fi
    if "$force" || "$ui_newer" || [[ ! -f "$lib" ]] ||
        [[ "$firmware/blood_fw/src/lib.blood" -nt "$lib" ]] ||
        [[ "$firmware/blood_fw/package.blood" -nt "$lib" ]]; then
        "$scripts/build-fw-blood.sh"
    fi
}

source_hash() {
    {
        cd -- "$firmware"
        {
            git ls-files -z --cached --others --exclude-standard -- \
                main boards blood_fw CMakeLists.txt partitions.csv dependencies.lock sdkconfig.defaults
            if [[ -f sdkconfig.local ]]; then printf 'sdkconfig.local\0'; fi
            if [[ -f main/blood_gen/liblark_fw.a ]]; then printf 'main/blood_gen/liblark_fw.a\0'; fi
        } | sort -zu | while IFS= read -r -d '' file; do sha256sum -- "$file"; done
        sha256sum -- "$scripts/build.sh"
        printf 'board=vocat image=%s\n' "$idf_image"
    } | sha256sum | cut -d' ' -f1
}

build_once() {
    local started=$SECONDS hash stamp
    maybe_build_blood_fw
    hash=$(source_hash)
    stamp="$firmware/build/.lark-source-hash"
    if ! "$force" && [[ -f $stamp && $(<"$stamp") == "$hash" && -f "$firmware/build/lark.bin" ]]; then
        printf 'vocat: up to date (lark.bin, source %s)\n' "${hash:0:12}"
        return 0
    fi
    install -d -m 700 -- "$ccache_dir"
    # Let the container shell expand its own arguments and paths.
    # shellcheck disable=SC2016
    "${runtime[@]}" run --rm "${run_user[@]}" "${run_env[@]}" \
        --env IDF_CCACHE_ENABLE=1 --env "CCACHE_DIR=$ccache_mount" --env CCACHE_BASEDIR=/project \
        -v "$firmware:/project:z" -v "$ccache_dir:$ccache_mount:z" -w /project \
        "$idf_image" \
        bash -ec '
            umask 077
            build=/project/build
            defaults=(/project/sdkconfig.defaults /project/sdkconfig.local)
            # Kconfig defaults do not override an existing sdkconfig.
            actions=(build)
            for file in "${defaults[@]}"; do
                if [[ $file -nt "$build/sdkconfig" ]]; then
                    rm -f "$build/sdkconfig"
                    actions=(reconfigure build)
                    break
                fi
            done
            IFS=";"
            idf.py -C /project -B "$build" -D "SDKCONFIG=$build/sdkconfig" \
                -D "SDKCONFIG_DEFAULTS=${defaults[*]}" "${actions[@]}"
        '
    printf '%s' "$hash" > "$stamp"
    printf 'vocat: built in %ss (lark.bin)\n' "$((SECONDS - started))"
}

build_once
