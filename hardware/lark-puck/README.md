# Lark Puck (Rev A) — Custom Wi-Fi 6 + Round AMOLED + 15W DSP Companion

A clean, wall-powered tabletop Lark companion built around a single-sided **4-layer JLCPCB carrier PCB** (`100 × 80 mm`), **JLC3DP MJF PA12 Nylon** acoustic enclosure, and off-the-shelf core modules easy to source in **Australia** — giving you dual-band **2.4/5 GHz Wi-Fi 6**, **XMOS XU316 far-field AEC**, a **15W closed-loop DSP speaker**, and a **466×466 round AMOLED** (or Waveshare SPI touch LCD) with zero fine-pitch BGA or bare AMOLED glass bring-up risk.

![System Block Architecture](renders/schematic_block.png)

## Hardware Highlights

| Subsystem | Component | Why It Beats VoCat / BOX-3 |
| :--- | :--- | :--- |
| **Compute & Wi-Fi 6** | `ESP32-C5-WROOM-1-N8R8` (`C51950749`) | Dual-band **2.4 + 5 GHz Wi-Fi 6 (`802.11ax`)**, 8 MB Flash, 8 MB PSRAM, native USB-C JTAG/flash, ESP-IDF 5.5 supported |
| **Far-Field Mics & AEC** | **Seeed ReSpeaker Lite (I2S / No-XIAO)** | Plugs into standard 2×7 2.54 mm XIAO socket (`J1`, pin 12 `3V3` NC). XMOS XU316 hardware AEC, noise suppression & AGC |
| **Speaker & DSP Amp** | **`TAS5805M`** (`C9900265415`) + **Tectonic `TEBM35C10-4`** (or **Dayton `ND65-4`**) | **15W PBTL mono** on 12V USB-C PD with onboard 15-band biquad EQ & DRC inside a **sealed ~0.42 L acoustic chamber** |
| **Bit-Sync AEC** | Shared `I2S_BCLK / WS / DOUT` to XMOS + `TAS5805M` | Both amp and XMOS AEC reference receive identical digital samples on the same clock edges — clean loud-TTS barge-in |
| **Wall Power (Single Cable)** | **`CH224K`** (`C970725`) + **`TPS54302`** (`5.07V`) + **`SY8089AAAC`** (`3.33V`) | Any USB-C PD wall brick negotiates **12V** for 15W amp headroom; falls back safely to **5V** on a laptop USB port (`PD_PG` tells firmware to cap amp to 1.5W). Cool buck converters won't skew `SHT40` |
| **Display & Touch** | `J4` 2×7 Universal QSPI/SPI + I2C Touch Header | Drives a **1.75" 466×466 round AMOLED** (`CO5300` + `CST9217`, true black at night, ~22 ms QSPI refresh) **or** stock **Waveshare 2.8"/3.5"/1.69" SPI touch LCD** |
| **Controls & Halo** | Alps `EC11E` dial + `MSK12C02` slide mute + **8× `SK6812RGBW`** | Tactile volume/PTT dial, hardware slide mute with warm-red LED, and RGB + **true 3000K warm-white** halo behind a frosted SLA diffuser |
| **Lark `v0.29.0` Sensors** | `SHT40` (thermal slot) + `ICM-42670-P` + `BH1750FVI` + `TCA9555PWR` | Room temp/RH, shake/flip IMU, automatic bedroom/daytime lux dimming, and 16-bit I2C GPIO expander |

![PCB Layout](renders/pcb_layout.png)

![Acoustic Enclosure & Cutaway](renders/enclosure_views.png)

---

## Files in This Package

- **KiCad 8 Project:** `pcb/lark-puck.kicad_pro`, `pcb/lark-puck.kicad_sch`, `pcb/lark-puck.kicad_pcb`
- **JLCPCB SMT Files:** `jlcpcb/bom.csv` (36 unique LCSC SKUs, 76 top-side SMT parts), `jlcpcb/cpl.csv`
- **3D Acoustic Enclosure (JLC3DP):**
  - `cad/enclosure.scad` — full parametric OpenSCAD source (`SPEAKER_DRIVER = "TEBM35C10"` or `"ND65_4"`, `SCREEN_MODULE = "AMOLED_175"` or `"IPS_28"`)
  - `cad/01_base_acoustic_chamber.stl` — watertight base shell blank (compile full front baffle/rear cutouts via `enclosure.scad` in OpenSCAD for your chosen driver/screen!)
  - `cad/02_top_screen_mic_bezel.stl` — watertight upper bezel shell with solid deck & 10.5 mm rotary shaft bore
  - `cad/03_led_diffuser_ring.stl` — print-ready frosted SLA halo ring (`r = 18.0 mm`)
  - `cad/04_knurled_volume_knob.stl` — print-ready 28 mm knurled chamfered knob (`6.15 mm` D-shaft press-fit for `EC11E`)
- **Generators & Self-Checks:** `scripts/gen_pcb.py` (ERC/DRC + courtyard + keepout + boot-pin assertions) & `scripts/gen_cad.py` (2-manifold watertightness & volume verification)

---

## Ordering Guide (Australia)

### 1. JLCPCB — 4-Layer PCB + Top-Side SMT Assembly (~A$280–390 for 5 boards shipped to AU)
1. Open `pcb/lark-puck.kicad_pcb` in **KiCad 8/9**, finish interactive routing/GND zone refill (`B`), run `Inspect → Design Rules Checker`, and export **Gerbers + Excellon Drill** (`File → Fabrication Outputs`).
   > **Rev A pre-order sanity check:** Confirm `USBLC6-2SC6` pin 5 connects to `+5V` (never `12V VBUS_PD`), `J1` pin 12 (`3V3`) is NC, `ESP32-C5` `IO15..20` are NC, `IO27` has its 10 kΩ pull-up, and `ANT_KEEPOUT` is copper-free across all 4 layers.
2. Upload Gerbers to **JLCPCB**:
   - **Layers:** 4-layer, `JLC04161H-7628`, `1.6 mm`, Matte Black soldermask, ENIG (recommended for `TAS5805M` / `SHT40` / `ICM-42670` fine-pitch pads)
   - **PCB Assembly:** **Top side only** (all 76 SMT parts are on `F.Cu`), upload `jlcpcb/bom.csv` + `jlcpcb/cpl.csv`
   - Leave through-hole parts (`J1`, `J2`, `J4`, `SW3`) for quick 5-minute hand soldering — saves JLCPCB THT hand-assembly fees!

### 2. JLC3DP — Acoustic Shell + Diffuser (~A$30–45/unit shipped to AU)
1. Open `cad/enclosure.scad` in OpenSCAD, pick your `SPEAKER_DRIVER` (`"TEBM35C10"` or `"ND65_4"`) and `SCREEN_MODULE` (`"AMOLED_175"` or `"IPS_28"`), and export the 4 STLs (`PART = "base"`, `"bezel"`, `"diffuser"`, `"knob"`).
2. Upload to **JLC3DP** (combined with your JLCPCB shipment!):
   - `base` + `bezel`: **MJF PA12 Nylon (Dyed Matte Black)** — rigid, zero layer lines, airtight acoustic chamber.
   - `diffuser`: **SLA 8001 / UTR-8100 Translucent Resin** (sanded/matte finish) for smooth 3000K halo diffusion.
   - `knob`: **MJF PA12 Black** (~A$4) or **JLCCNC Bead-Blasted Anodized Aluminum** (~A$25) for luxury tactile weight.

### 3. Off-the-Shelf Parts (Local AU Stockists)

| Item | Recommended Part | AU Stockist | Est. Price (AUD) |
| :--- | :--- | :--- | ---: |
| **Far-Field Mic + AEC** | Seeed ReSpeaker Lite (I2S / No-XIAO) | **Core Electronics AU** / Pakronics | ~A$43 |
| **Speaker Driver (pick 1)** | **Tectonic `TEBM35C10-4`** (54 mm BMR, 180° dispersion) *or* **Dayton `ND65-4`** (2.5" Al cone) | **RS Australia** (`TEBM35C10-4`) / **Wagner Electronics AU** (`ND65-4`) | ~A$18–35 |
| **Touch Screen (pick 1)** | **1.75" 466×466 Round QSPI AMOLED** *or* **Waveshare 2.8"/3.5" SPI Touch LCD** | **Core Electronics AU** (Waveshare) / AliExpress Official Store | ~A$25–45 |
| **Hardware Kit** | 2×7 2.54 mm female headers, JST-XH 2P pigtail, M3×4×5 brass heat-set inserts, M3×8 black screws, 18W+ USB-C PD brick | **Core Electronics AU** / Jaycar | ~A$20 |

---

## Electrical Quick Reference

### Shared 400 kHz I2C Bus (`GPIO0 = SDA`, `GPIO1 = SCL`) — Zero Collisions
| 7-Bit Address | Device | Function |
| :--- | :--- | :--- |
| `0x15` / `0x38` | Touch Controller (`CST9217` / `FT6336` via `J4`) | Capacitive touch input |
| `0x20` | `U10` `TCA9555PWR` (`A0=A1=A2=GND`) | EC11 dial (`P00..P02`), Mute (`P03`), `AMP_PDN` (`P04`), Display/Touch RST/BL/INT (`P05..P10`), `PD_PG` (`P11`), Radar (`P12`) |
| `0x23` | `U9` `BH1750FVI` (`ADDR=GND`) | Ambient lux for smooth bedroom/daytime auto-dimming |
| `0x2C` | `U5` `TAS5805M` (`ADR=GND`) | 15W PBTL DSP amp config, biquad EQ, DRC excursion protection |
| `0x42` | `J1` ReSpeaker Lite (`XMOS XU316`) | Mutes ReSpeaker's onboard 5W amp while keeping digital AEC active |
| `0x44` | `U7` `SHT40-AD1B-R2` | Room temp & humidity (thermally isolated via milled U-slot) |
| `0x68` | `U8` `ICM-42670-P` (`AD0=GND`, `CS=3V3`) | 6-axis IMU shake & flip events |

### Bench Bring-Up Sequence
1. **First power-on via laptop 5V USB-C** (before plugging in ReSpeaker Lite or speaker): verify `+5V` ≈ `4.6–5.0V`, `+3V3` ≈ `3.33V`, and native USB-Serial/JTAG enumeration on `GPIO13/14`.
2. **I2C bus scan:** Confirm `0x20`, `0x23`, `0x2C`, `0x44`, `0x68` all ACK cleanly; verify `TCA9555 P11 (PD_PG)` reads inactive on 5V USB.
3. **12V PD wall brick test:** Plug in an 18W+ USB-C PD charger; confirm `VBUS_PD = 12.0V`, `+5V = 5.07V`, `+3V3 = 3.33V`, and `TCA9555 P11 (PD_PG)` asserts active.
4. **Dock ReSpeaker Lite (flashed with I2S firmware via DFU) + connect speaker (`J2`) + display (`J4`)**, disable ReSpeaker's onboard amp via I2C `0x42`, initialize `TAS5805M` in PBTL mono (`0x2C`), and bring up `firmware/boards/puck/` targeting `esp32c5` on Lark wire protocol `v2`!
