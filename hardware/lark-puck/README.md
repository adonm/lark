# Lark Puck (Rev B) — Twin-Circle Dieter Rams Wi-Fi 6 + AMOLED + 15W DSP Companion

A low-slung, wall-powered **Twin-Circle Braun-inspired acoustic monolith** (`160 × 86 × 78 mm`) with a seamless **18°-reclined front face** — left circle **1.75" 466×466 Round AMOLED** framed directly by a **frosted 3000K warm-white / RGB halo ring**, right circle matched **concentric Braun dot grille** concealing a forward-firing **Tectonic 54 mm BMR** (or **Dayton `ND65-4`**) inside a dedicated **airtight 0.37 L sealed acoustic chamber**.

![Acoustic Enclosure & Cutaway](renders/enclosure_views.png)

![System Block Architecture](renders/schematic_block.png)

## Why This Layout Works

- **Balanced screen & speaker ergonomics:** Wide, low 2:1 tabletop silhouette (`160 × 78 mm`) stays planted when tapping the touchscreen, tilts both screen and speaker **18° toward your eyes/ears**, and eliminates the ugly horizontal front split line by moving service access to a recessed rear backplate.
- **True acoustic isolation (Left/Right split):** A full **3.5 mm airtight internal bulkhead** divides the unibody into:
  - **Left Electronics Bay:** Compact **84 × 72 mm 4-layer JLCPCB mainboard** mounted parallel to the 18° front plane (putting the **Ø 52 mm 8× `SK6812RGBW` halo** directly around the round AMOLED on a single PCB!), rear-docked **ReSpeaker Lite** with dual MEMS mics facing up along the top spine (out of the speaker's forward lobe for peak XMOS AEC!), flush left-edge slide mute switch + warm-red LED, and thermally-isolated `SHT40`.
  - **Right Sealed 0.37 L Acoustic Bay:** Zero electronics inside the speaker cavity — pure forward-firing **Tectonic `TEBM35C10-4` 54 mm BMR** (180° room-filling dispersion, zero down-firing table comb-filtering!) driven by **15W `TAS5805M` PBTL DSP** through a silicone-sealed bulkhead wire grommet, with a **sealed top-right pocket** holding the knurled **Alps `EC11E` volume/PTT dial**.
- **Single USB-C wall cable:** `CH224K` negotiates **12V USB-C PD** for full 15W speaker headroom and asserts `PD_PG` (`TCA9555 P11`) so firmware automatically caps output to 1.5W on a 5V laptop USB port during flashing.

![PCB Layout](renders/pcb_layout.png)

---

## Hardware Highlights

| Subsystem | Component | Key Benefit |
| :--- | :--- | :--- |
| **Compute & Wi-Fi 6** | `ESP32-C5-WROOM-1-N8R8` (`C51950749`) | Dual-band **2.4 + 5 GHz Wi-Fi 6 (`802.11ax`)**, 8 MB Flash, 8 MB PSRAM, native USB-C JTAG/flash, ESP-IDF 5.5 |
| **Far-Field Mics & AEC** | **Seeed ReSpeaker Lite (I2S / No-XIAO)** | Rear-docked on 2×7 2.54 mm XIAO socket (`J1`, pin 12 `3V3` NC); XMOS XU316 hardware AEC, NS & AGC |
| **Speaker & DSP Amp** | **`TAS5805M`** (`C9900265415`) + **Tectonic `TEBM35C10-4`** (or **Dayton `ND65-4`**) | **15W PBTL mono** on 12V PD with onboard 15-band biquad EQ & DRC, bit-synchronous I2S with XMOS AEC |
| **Display & Halo** | `J4` QSPI/SPI + Touch Header + **8× `SK6812RGBW`** (`C5380878`) | **1.75" 466×466 Round AMOLED** (true black, ~22 ms QSPI refresh) framed by a **Ø 54 mm frosted SLA 3000K halo** |
| **Power Regulators** | `CH224K` (`C970725`) + `TPS54302` (`5.07V`) + `SY8089AAAC` (`3.33V`) | Cold-running synchronous bucks preserve `SHT40` accuracy; `USBLC6` ESD clamp safely tied to regulated `+5V` |
| **Controls & Sensors** | Alps `EC11E` (top-right dial via `J5`) + `MSK12C02` mute + `SHT40` + `ICM-42670-P` + `BH1750FVI` + `TCA9555PWR` | Tactile dial + PTT, physical slide mute w/ warm-red LED, room temp/RH (milled slot), shake/flip IMU, lux auto-dimming |

---

## Files in This Package

- **KiCad 8 Project:** `pcb/lark-puck.kicad_pro`, `pcb/lark-puck.kicad_sch`, `pcb/lark-puck.kicad_pcb`
- **JLCPCB SMT Files:** `jlcpcb/bom.csv` (36 unique LCSC SKUs, 76 top-side SMT parts), `jlcpcb/cpl.csv`
- **3D Acoustic Enclosure (JLC3DP):**
  - `cad/enclosure.scad` — parametric OpenSCAD (`SPEAKER_DRIVER = "TEBM35C10"` or `"ND65_4"`, `SCREEN_MODULE = "AMOLED_175"` or `"IPS_28"`)
  - `cad/01_unibody_monolith.stl` — watertight 18°-reclined unibody shell (`160 × 86 × 78 mm`; compile exact driver/screen cutouts via `enclosure.scad`)
  - `cad/02_rear_service_plate.stl` — watertight recessed rear access backplate
  - `cad/03_screen_halo_diffuser.stl` — print-ready Ø 54 mm frosted SLA 8001 halo ring framing the round AMOLED
  - `cad/04_knurled_volume_knob.stl` — print-ready 28 mm low-profile knurled dial (`6.15 mm` D-shaft for Alps `EC11E`)
- **Generators & Verifiers:** `scripts/gen_pcb.py` (ERC/DRC, courtyard, keepout & boot-pin checks) · `scripts/gen_cad.py` (2-manifold watertight STL & chamber-volume verification)

---

## Ordering Guide (Australia)

### 1. JLCPCB — 4-Layer PCB + Top-Side SMT (~A$260–370 for 5 boards shipped to AU)
1. Open `pcb/lark-puck.kicad_pcb` in **KiCad 8/9**, finish copper routing/zone refills (`B`), run KiCad DRC, and export **Gerbers + Excellon Drill**.
   > **Rev B pre-order check:** Confirm `USBLC6-2SC6` pin 5 connects to `+5V`, `J1` pin 12 (`3V3`) is NC, `ESP32-C5` `IO15..20` are NC, `IO27` has its 10 kΩ pull-up, and `ANT_KEEPOUT` is copper-free on all 4 layers.
2. Order **4-layer `JLC04161H-7628` (`1.6 mm`, Matte Black, ENIG)** with **Top-Side SMT** using `jlcpcb/bom.csv` + `jlcpcb/cpl.csv` (hand-solder THT headers `J1`/`J2`/`J4`/`J5` in 5 minutes to avoid hand-assembly surcharges).

### 2. JLC3DP — Seamless Monolith Shell (~A$35–50/unit shipped to AU)
1. In `cad/enclosure.scad`, pick `SPEAKER_DRIVER` (`"TEBM35C10"` or `"ND65_4"`) & `SCREEN_MODULE` (`"AMOLED_175"` or `"IPS_28"`) and export all 4 parts (`PART = "unibody"`, `"backplate"`, `"diffuser"`, `"knob"`).
2. Order in **JLC3DP** alongside your PCBs:
   - `unibody` + `backplate`: **MJF PA12 Nylon (Dyed Matte Black)** — airtight, stiff, zero layer lines.
   - `diffuser`: **SLA 8001 / UTR-8100 Frosted Translucent Resin**.
   - `knob`: **MJF PA12 Black** (~A$4) or **JLCCNC Bead-Blasted Anodized Aluminum** (~A$25).

### 3. Off-the-Shelf Parts (AU Stockists)

| Item | Recommended Part | AU Stockist | Est. Price (AUD) |
| :--- | :--- | :--- | ---: |
| **Far-Field Mic + AEC** | Seeed ReSpeaker Lite (I2S / No-XIAO) | **Core Electronics AU** / Pakronics | ~A$43 |
| **Speaker Driver (pick 1)** | **Tectonic `TEBM35C10-4`** (54 mm BMR) *or* **Dayton `ND65-4`** (2.5" Al cone) | **RS Australia** (`TEBM35C10-4`) / **Wagner Electronics AU** (`ND65-4`) | ~A$18–35 |
| **Touch Screen (pick 1)** | **1.75" 466×466 Round QSPI AMOLED** *or* **Waveshare 2.8"/1.69" SPI Touch LCD** | **Core Electronics AU** (Waveshare) / Waveshare AliExpress | ~A$25–45 |
| **Controls & Hardware** | Alps `EC11E` rotary encoder (w/ M7 nut), JST-XH 2P & 5P pigtails, 2×7 2.54 mm headers, M3×4×5 heat-set inserts + M3×8 black screws, 18W+ USB-C PD brick | **Core Electronics AU** / Jaycar | ~A$25 |

---

## Shared 400 kHz I2C Map (`GPIO0 = SDA`, `GPIO1 = SCL`)

| 7-Bit Addr | Device | Function |
| :--- | :--- | :--- |
| `0x15` / `0x38` | Touch Controller (`CST9217` / `FT6336` via `J4`) | Capacitive touch |
| `0x20` | `U10` `TCA9555PWR` (`A0=A1=A2=GND`) | Top-right EC11 dial (`P00..P02`), Mute (`P03`), `AMP_PDN` (`P04`), Disp/Touch RST/BL/INT (`P05..P10`), `PD_PG` (`P11`), Radar (`P12`) |
| `0x23` | `U9` `BH1750FVI` (`ADDR=GND`) | Front-bezel lux auto-dimming |
| `0x2C` | `U5` `TAS5805M` (`ADR=GND`) | 15W PBTL DSP amp config, biquad EQ & DRC |
| `0x42` | `J1` ReSpeaker Lite (`XMOS XU316`) | Disables onboard 5W amp while keeping digital AEC active |
| `0x44` | `U7` `SHT40-AD1B-R2` | Room temp/RH (milled thermal isolation slot) |
| `0x68` | `U8` `ICM-42670-P` (`AD0=GND`, `CS=3V3`) | 6-axis IMU shake & flip |
