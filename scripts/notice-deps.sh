#!/usr/bin/env bash
# Print the Go modules linked into the lark-edge, lark-library, and lark-ops
# binaries with their versions and detected licences. Regenerate the matching
# NOTICE list with this.
set -euo pipefail
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=scripts/go-bin.sh
source "$scripts/go-bin.sh"
GO_BIN=$(resolve_go)
cd -- "$scripts/../lark"

template='{{with .Module}}{{if not .Main}}{{.Path}} {{.Version}}{{end}}{{end}}'
{
    "$GO_BIN" list -deps -f "$template" ./cmd/lark-edge
    "$GO_BIN" list -deps -tags sqlite_fts5 -f "$template" ./cmd/lark-library
    "$GO_BIN" list -deps -f "$template" ./cmd/lark-ops
} | sort -u |
    while read -r module version; do
        dir=$("$GO_BIN" list -m -f '{{.Dir}}' "$module")
        license=unknown
        if [[ -n $dir ]]; then
            for file in "$dir"/LICENSE* "$dir"/COPYING*; do
                [[ -f $file ]] || continue
                text=$(head -40 "$file")
                case $text in
                    *"Mozilla Public License"*) license=MPL-2.0 ;;
                    *"Apache License"*) license=Apache-2.0 ;;
                    *"MIT License"* | *"Permission is hereby granted, free of charge"*) license=MIT ;;
                    *"Redistribution and use in source and binary forms"*) license=BSD-3-Clause ;;
                esac
                break
            done
        fi
        printf '%s %s — %s https://%s\n' "$module" "$version" "$license" "$module"
    done
