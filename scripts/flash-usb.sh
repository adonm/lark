#!/usr/bin/env bash
set -euo pipefail

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=scripts/uvx.sh
source "$scripts/uvx.sh"

usage() {
    echo "Usage: $0 [serial-device]  # default /dev/ttyACM0 when unambiguous" >&2
}

port=""
while (($#)); do
    case $1 in
        -h|--help)
            usage
            exit 0
            ;;
        -*)
            usage
            exit 2
            ;;
        *)
            if [[ -n $port ]]; then usage; exit 2; fi
            port=$1
            shift
            ;;
    esac
done

if [[ -z "$port" ]]; then
    shopt -s nullglob
    acm_ports=(/dev/ttyACM*)
    all_ports=(/dev/ttyACM* /dev/ttyUSB*)
    shopt -u nullglob
    if [[ ${#acm_ports[@]} != 1 ]]; then
        echo "Specify the USB port for esp-vocat: $0 /dev/ttyACM0" >&2
        if ((${#all_ports[@]} > 0)); then
            printf 'Detected serial ports: %s\n' "${all_ports[*]}" >&2
        else
            echo "No /dev/ttyACM* or /dev/ttyUSB* ports detected." >&2
        fi
        exit 2
    fi
    port=${acm_ports[0]}
fi
build="$scripts/../firmware/build"
if [[ ! -s "$build/lark.bin" || ! -s "$build/flash_args" ]]; then
    echo "Build esp-vocat with ./scripts/build.sh before flashing." >&2
    exit 1
fi
cd -- "$build"
echo "Flashing esp-vocat on $port"
run_uvx --from esptool esptool --chip esp32s3 --port "$port" --baud 460800 \
    write-flash --no-progress @flash_args
