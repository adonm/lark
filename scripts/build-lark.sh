#!/usr/bin/env bash
# Shared release build for `lark deploy` and scripts/setup-host.sh.
# Sourcing this file defines lark_build; running it builds the real-time edge
# and the library provisioner. The TypeScript brain and operator CLI run via node.
set -euo pipefail
umask 077

lark_build() {
    local edge=${1-} library=${2-}
    if [[ -z $edge || -z $library ]]; then
        printf 'Usage: %s EDGE_OUTPUT LIBRARY_OUTPUT\n' "$0" >&2
        return 2
    fi
    local repo data_home data native module libs sums
    local -a files
    repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
    data_home=${XDG_DATA_HOME:-$HOME/.local/share}
    data=$data_home/lark
    # shellcheck source=scripts/go-bin.sh
    source "$repo/scripts/go-bin.sh"
    local GO_BIN
    GO_BIN=$(resolve_go)
    mkdir -p -- "$(dirname -- "$edge")" "$(dirname -- "$library")"
    install -d -m 700 -- "$data/lib" "$data/stt-models"
    (
        cd -- "$repo/lark"
        export CGO_ENABLED=1
        export CGO_LDFLAGS="-Wl,-rpath,\$ORIGIN/lib${CGO_LDFLAGS:+ $CGO_LDFLAGS}"
        "$GO_BIN" mod download github.com/k2-fsa/sherpa-onnx-go-linux/v2
        "$GO_BIN" mod verify
        "$GO_BIN" build -trimpath -ldflags="-s -w -extldflags \"-Wl,-rpath,\$ORIGIN/lib\"" -o "$edge" ./cmd/lark-edge
        case $("$GO_BIN" env GOARCH) in
            amd64) native=x86_64-unknown-linux-gnu ;;
            arm64) native=aarch64-unknown-linux-gnu ;;
            arm) native=arm-unknown-linux-gnueabihf ;;
            *) printf 'Unsupported Linux architecture for the sherpa-onnx native libraries.\n' >&2; exit 1 ;;
        esac
        module=$("$GO_BIN" list -m -f '{{.Dir}}' github.com/k2-fsa/sherpa-onnx-go-linux/v2)
        libs=$module/lib/$native
        files=(libsherpa-onnx-c-api.so libonnxruntime.so)
        if [[ -f "$libs/libsherpa-onnx-cxx-api.so" ]]; then
            files+=(libsherpa-onnx-cxx-api.so)
        fi
        sums=$(mktemp "$data/lib/.SHA256SUMS.sherpa.XXXXXXXX")
        trap 'rm -f -- "$sums"' EXIT
        (
            cd -- "$libs"
            sha256sum -- "${files[@]}" > "$sums"
            for lib in "${files[@]}"; do
                install -m 755 -- "$lib" "$data/lib/.$lib.new"
                mv -fT -- "$data/lib/.$lib.new" "$data/lib/$lib"
            done
        )
        (cd -- "$data/lib"; sha256sum --check --status "$sums")
        chmod 644 -- "$sums"
        mv -fT -- "$sums" "$data/lib/SHA256SUMS.sherpa"
        trap - EXIT
    )
    (
        cd -- "$repo/lark"
        CGO_ENABLED=1 "$GO_BIN" build -tags sqlite_fts5 -trimpath -ldflags="-s -w" -o "$library" ./cmd/lark-library
    )
    chmod 700 -- "$edge" "$library"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
    lark_build "$@"
fi
