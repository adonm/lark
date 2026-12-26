# Lark KALLSUP (Rev K — 2A Matte White)

A compact, cordless tabletop Lark voice & screen instrument (`70 × 70 × 130 mm`)
built by snapping a **matte-white 22°-angled Top-Hat** directly onto an **uncut
IKEA KALLSUP** white Bluetooth speaker (`~A$10`), powered by a **Waveshare
`ESP32-S3-Touch-LCD-1.85C` V2** (`SKU 30683`) and a **protected `2500 mAh` LiPo**
tucked inside KALLSUP's rear cavity.

![Lark KALLSUP Rev K — Matte White Hero](renders/puck_hero.jpg)

![Lark KALLSUP Rev K — Cordless Exploded Assembly](renders/puck_exploded.jpg)

![Engineering Blueprint](renders/blueprint.svg)

![Zero-Custom-PCB Cordless Wiring Diagram](renders/wiring.svg)

## Why Rev K (IKEA KALLSUP + Waveshare 1.85C V2)

- **Zero custom PCB, zero external speaker amp, zero external ReSpeaker:** The
  **Waveshare `ESP32-S3-Touch-LCD-1.85C` V2 (`Rev2.0`)** packs the **exact same
  chipset** as Lark's existing `ESP-VoCat v1.2` firmware (`ESP32-S3R8` 16M/8M +
  `ST77916` `360×360` QSPI touch + `CST816S` + **`ES8311` DAC** + **`ES7210`
  dual-mic AEC ADC** + **`NS4150B` 3 W Class-D amp** + onboard Li-ion charger).
  It drives KALLSUP's stock `45 mm` `4 Ω 3 W` speaker directly via 2 wires.
- **Zero cutting of the IKEA shell:** Unscrew KALLSUP's 2 bottom screws, lift
  out IKEA's stock PCB and unprotected 750 mAh cell, and snap the matte-black
  PA12 shadow-gap collar onto the top. Six wires (speaker + protected LiPo +
  rear `90°` USB-C extender) drop cleanly through KALLSUP's right top-button
  port while keeping the `45 mm` acoustic cavity sealed.
- **Cordless (`10–36 h`) + single rear USB-C port:** A protected `2500 mAh`
  `104050` LiPo pouch fits flat in KALLSUP's padded rear bay, while a short
  `90°` USB-C extender exits KALLSUP's existing rear USB-C cutout for charging,
  desk power, and flashing.

## Bill of Materials

| Part | Model | Notes | Est. Price (AUD) |
| --- | --- | --- | ---: |
| **Speaker Base** | **IKEA `KALLSUP`** (`White`, `605.941.59`, `70×70×70 mm`) | Keep shell, `45 mm` `4 Ω 3 W` driver & sealed backplate; discard stock PCB + bare cell | ~A$10 |
| **Brain + Display + Audio** | **Waveshare `ESP32-S3-Touch-LCD-1.85C` V2** (`SKU 30683`, bare board — **verify `Rev2.0` / `V2` sticker!**) | `ESP32-S3R8` (16M Flash / 8M PSRAM), `360×360` `ST77916` QSPI + `CST816S`, **`ES8311` + `ES7210` dual-mic AEC + `NS4150B` 3W amp**, onboard Li-ion charger (`MX1.25`) | ~A$40 |
| **Battery** | **Protected `3.7 V 2500 mAh` LiPo Pouch (`104050`, `50×40×10 mm`)** (alt: `103450` `2000 mAh`) with `MX1.25` 2-pin plug | **Must have onboard PCM (`DW01A`/`FS8205A`).** Never wire IKEA's unprotected stock 750 mAh cell directly! | ~A$14 |
| **Crown Dial** | **Adafruit `4991` / `5880` I2C QT Rotary Encoder** (`seesaw 0x36`) + **`Alps EC11E`** (`6 mm` D-shaft) + `SH1.0`→`Qwiic` cable | Hardware quadrature + push-to-talk click over 4-wire I2C (`GPIO10/11`) — zero extra GPIOs | ~A$10 |
| **Mute Switch** | **Miniature panel-mount SPDT slide switch (`SS-12D00G3`)** | Left flank physical mute (`GPIO43`, internal pull-up; `LOW` = muted) | ~A$2 |
| **Warm Halo (Optional)** | **50 mm 12-LED `SK6812RGBW` (`3000K` warm-white) ring** + `330 Ω` resistor | Sits behind frosted SLA diffuser around display (`GPIO44`) | ~A$6 |
| **Cables & Fasteners** | Short `10 cm` **`90°` USB-C male→female extender**, `4× M3×4×5` brass heat-set inserts, `4× M3×8` countersunk screws, `3× M2×4` screws (board), `1.5 mm` silicone gasket cord, neutral-cure RTV silicone | Seals cable port & collar perimeter so the `45 mm` speaker stays airtight | ~A$10 |
| **3D-Printed Top-Hat Kit** | **JLC3DP** (5 small parts, zero full speaker box): `01` **SLA 9600 White Resin** (matte satin) matching KALLSUP white; `02` **MJF PA12 Matte Black**; `03` **SLA 8001 Frosted Clear**; `04` **CNC 6061 Silver Anodized Al**; `05` **Signal Orange** | 100% pure-Bloodshot CAD via [bloodshot/lark_puck.blood](bloodshot/lark_puck.blood) (`GLB` + watertight `STL`) | ~A$28 |
| **Total** | | **Complete cordless tabletop Lark unit** | **~A$120** |

## Pin-to-Pin Wiring (`ESP32-S3-Touch-LCD-1.85C` V2)

All display, touch, dual-mic AEC, speaker amp, and battery charging paths are
internal to the Waveshare `1.85C` V2 PCB — only **5 clean plug-in connections**
are needed:

| Peripheral | Connector / Signal | ESP32-S3 Pin | Notes |
| --- | --- | --- | --- |
| **Stock KALLSUP `45 mm` Speaker** | `SPK` (`2-pin MX1.25`) | Onboard `NS4150B` (`PA_CTRL=GPIO15`) | Drop 2-pin lead through right button port; seal pass-through with a dab of RTV |
| **Protected `2500 mAh` LiPo** | `BAT` (`2-pin MX1.25`) | Onboard Li-ion PMIC | Double-check `+/−` polarity on `MX1.25` before plugging in! |
| **Rear `90°` USB-C Extender** | `USB-C` | Onboard `USB-C` | Exits KALLSUP's stock rear USB-C slot (charge + desk power + firmware flash) |
| **Adafruit `4991` Crown Dial** | `I2C` (`4-pin SH1.0`) | `SCL=GPIO10`, `SDA=GPIO11`, `3V3`, `GND` | I2C addr `0x36` (no conflict with `ES8311` `0x18`, `TCA9554` `0x20`, `ES7210` `0x40`, `PCF85063` `0x51`) |
| **Mute Slide Switch** | `UART` (`SH1.0` `TXD`) | `GPIO43` (`COM`), `GND` (`NC`) | Internal pull-up; `LOW` = hardware muted (`ES7210` mic gain muted + audio stream gated) |
| **3000K Halo Ring (Optional)** | `UART` (`SH1.0` `RXD`) | `GPIO44` (`DIN` via `330 Ω`), `VBAT/5V`, `GND` | Drives `SK6812RGBW` warm-white ring behind `03_screen_halo_diffuser.stl` |

### Firmware Board Delta vs. `ESP-VoCat v1.2`

Lark's existing native Xtensa LX7 Blood + ESP-IDF firmware (`firmware/blood_fw` +
`lark_ui`) already targets the exact same `ST77916` (`360×360`), `CST816S`,
`ES8311`, `ES7210`, and `NS4150B` peripherals. The only BSP pin mapping deltas
for `Waveshare ESP32-S3-Touch-LCD-1.85C` V2 (`Rev2.0`) are:

- **QSPI LCD (`ST77916`):** `CS=21`, `SCK=40`, `D0..D3=46/45/42/41`, `BL=5`, `RST=TCA9554 P1`
- **Touch (`CST816S`, `0x15`):** `SDA=1`, `SCL=3`, `INT=4`, `RST=TCA9554 P0`
- **Shared System I2C (`400 kHz`):** `SDA=11`, `SCL=10` (`ES8311=0x18`, `TCA9554=0x20`, `Seesaw Crown=0x36`, `ES7210=0x40`, `PCF85063=0x51`)
- **I2S Audio (`ES8311` + `ES7210` + `NS4150B`):** `MCLK=2`, `BCK=48`, `LRCK=38`, `DOUT=47`, `DIN=39`, `PA_CTRL=15`

## Cordless Battery Safety & Expected Runtime

- **Safety rule:** IKEA KALLSUP's factory `750 mAh` cell has **no onboard
  protection IC** (protection lives on IKEA's original Bluetooth PCB). Always
  discard/recycle it and use a **protected** `3.7 V` LiPo pouch (`104050`
  `2500 mAh` or `103450` `2000 mAh`) with a built-in PCM and verify `MX1.25`
  polarity with a multimeter before plugging in.
- **Expected runtime (`2500 mAh`):**
  - Always-on dimmed screen + Wi-Fi listening: **~10–14 hours**.
  - Auto-sleep backlight (wake on touch or crown twist): **~24–36 hours**.

## JLC3DP Printable Parts & Regeneration

All 5 watertight Z-up millimeter STLs, the multi-material 3D viewer assembly
([cad/lark_puck_kallsup.glb.gz](cad/lark_puck_kallsup.glb.gz)), and both OpenPBR
Vulkan GPU studio renders (`renders/puck_hero.jpg`, `renders/puck_exploded.jpg`)
are generated directly from [bloodshot/lark_puck.blood](bloodshot/lark_puck.blood):

- `cad/01_tophat_wedge_shell.stl.gz` (`gunzip` before JLC3DP upload) — `70×68×56 mm`
  matte-white `22°` Top-Hat shell (`SLA 9600 White Resin` w/ matte satin finish
  or `PA12 White`), `3.2 mm` walls, `Ø48.6 mm` display bore, `Ø51.2 mm` halo
  ledge, dual `Ø2.0 mm` front mic ports, recessed crown pocket + M7 bore, left
  mute slot, and `4× M3×4×5` bottom heat-set bosses.
- `cad/02_shadow_collar_base.stl` — `68×68×5 mm` recessed `1.8 mm` shadow-gap
  collar + zero-cut alignment skirt + cable port (`MJF PA12 Matte Black`).
- `cad/03_screen_halo_diffuser.stl` — `Ø51×4.5 mm` hairline warm-white halo
  ring (`SLA 8001 Frosted Clear`).
- `cad/04_knurled_crown_dial.stl` — `Ø27×11 mm` 32-flute knurled side crown with
  `6.1 mm` shaft bore (`CNC 6061 Silver Anodized Aluminum`).
- `cad/05_mute_slider_cap.stl` — `3.6×9×3.8 mm` tactile slider cap (`Signal
  Orange`).

Regenerate all STLs, GLB, and GPU studio renders in one command:

```bash
./blood/bin/lark puck-render
```

*(Pass `--set smoke_shell=true` to the Bloodshot binary to preview the optional
frosted smoked translucent shell finish.)*
