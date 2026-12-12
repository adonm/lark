#!/usr/bin/env bash
set -euo pipefail

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=scripts/uvx.sh
source "$scripts/uvx.sh"

usage() {
    echo "Usage: $0 [--board vocat|box3] [serial-device]  # default /dev/ttyACM0 when unambiguous" >&2
}

board_arg=""
port=""
while (($#)); do
    case $1 in
        --board)
            if (($# < 2)); then usage; exit 2; fi
            board_arg=$2
            shift 2
            ;;
        --board=*)
            board_arg=${1#--board=}
            shift
            ;;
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

BOARD=${board_arg:-${BOARD:-vocat}}
board=$BOARD
# shellcheck source=scripts/board.sh
source "$scripts/board.sh"

if [[ -z "$port" ]]; then
    shopt -s nullglob
    acm_ports=(/dev/ttyACM*)
    all_ports=(/dev/ttyACM* /dev/ttyUSB*)
    shopt -u nullglob
    if [[ $board != vocat || ${#acm_ports[@]} != 1 ]]; then
        echo "Specify the USB port for $board_name: $0 --board $board /dev/ttyACM0" >&2
        if ((${#all_ports[@]} > 0)); then
            printf 'Detected serial ports: %s\n' "${all_ports[*]}" >&2
        else
            echo "No /dev/ttyACM* or /dev/ttyUSB* ports detected." >&2
        fi
        exit 2
    fi
    port=${acm_ports[0]}
fi
build="$scripts/../firmware/$build_dir"
if [[ ! -s "$build/$board_image" || ! -s "$build/flash_args" ]]; then
    echo "Build $board_name with ./scripts/build.sh $board before flashing." >&2
    exit 1
fi
cd -- "$build"
echo "Flashing $board_name on $port"
run_uvx --from esptool esptool --chip esp32s3 --port "$port" --baud 460800 \
    write-flash --no-progress @flash_args
