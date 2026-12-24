#!/usr/bin/env bash
set -euo pipefail

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo=$(cd -- "$scripts/.." && pwd -P)
fw_crate="$repo/firmware/blood_fw"
ui_crate="$repo/blood/crates/lark_ui"
stage_ws="${XDG_CACHE_HOME:-$HOME/.cache}/lark-blood-fw-ws"
out_dir="$repo/firmware/main/blood_gen"

blood_esp=${BLOOD_ESP_BIN:-"$HOME/dev/blood/bin/blood-esp"}
std_store=${BLOOD_ESP_STD_STORE:-"$(dirname -- "$blood_esp")/std-store"}
esp_bin=${ESP_CLANG_BIN:-"$(find "$HOME/.espressif/tools/esp-clang" -maxdepth 3 -type d -name bin 2>/dev/null | head -n 1)"}

if [[ ! -x "$blood_esp" ]]; then
    echo "blood-esp compiler not found at $blood_esp (build from xtensa-esp32s3 branch of anomalyco/blood)" >&2
    exit 1
fi
if [[ -z "$esp_bin" || ! -x "$esp_bin/clang" ]]; then
    echo "esp-clang not found (run: idf_tools.py install esp-clang)" >&2
    exit 1
fi

# Stage a clean isolated workspace combining shared `blood/crates/lark_ui` + `firmware/blood_fw`
# so `blood-esp` never collides with host `blood/.blood/store-main` vintages.
mkdir -p "$stage_ws/lark_ui/src" "$stage_ws/lark_fw/src" "$out_dir"
cat >"$stage_ws/workspace.blood" <<'EOF'
Workspace {
    members: ["lark_ui", "lark_fw"]
}
EOF
cp -f "$ui_crate/package.blood" "$stage_ws/lark_ui/package.blood"
rm -f "$stage_ws/lark_ui/src/"*.blood
cp -f "$ui_crate/src/"*.blood "$stage_ws/lark_ui/src/"
cp -f "$fw_crate/package.blood" "$stage_ws/lark_fw/package.blood"
rm -f "$stage_ws/lark_fw/src/"*.blood
cp -f "$fw_crate/src/"*.blood "$stage_ws/lark_fw/src/"

(
    cd -- "$stage_ws"
    unset CC BLOOD_CC BLOOD_LLVM_BIN
    export BLOOD_STD_STORE="$std_store"
    "$blood_esp" test
    export BLOOD_CC="$esp_bin/clang"
    export BLOOD_LLVM_BIN="$esp_bin"
    "$blood_esp" build lark_fw --emit staticlib --target xtensa-esp32s3 \
        --emit-header "$out_dir/lark_fw_blood.h" \
        -o "$out_dir/liblark_fw.a"
)
printf 'blood-fw: built %s (%s)\n' "$out_dir/liblark_fw.a" "$(du -h "$out_dir/liblark_fw.a" | cut -f1)"
