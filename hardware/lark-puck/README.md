# Lark Puck (Rev H) — Zero-Custom-PCB Braun Wi-Fi 6 Companion

A simplified, **zero-custom-PCB** revision of the Twin-Circle Dieter Rams /
Braun acoustic monolith (`176 × 98 × 86 mm`). Features a **dark smoked walnut
translucent frosted shell** (JLC3DP **SLA 8001 Clear Resin — dyed smoked walnut
satin** or **CNC Frosted Smoked-Walnut Polycarbonate**, with **MJF PA12 Matte
Black** as an opaque drop-in alternative), sealed `~0.39 L` Dayton `ND65-4`
speaker chamber, XMOS far-field AEC mics, frosted 3000K halo ring, VoCat
Departure Mono round UI, and tactile controls — built entirely from
**off-the-shelf dev boards and point-to-point jumper wiring**, while upgrading
RF to **dual-band 2.4/5 GHz Wi-Fi 6 with an external adhesive FPC antenna**.

![Lark Puck Rev H — Twin-Circle Braun Wi-Fi 6 Monolith](renders/puck_hero.jpg)

![Lark Puck Rev H — Zero-Custom-PCB Exploded Assembly](renders/puck_exploded.jpg)

![Lark Puck Rev H — Engineering Blueprint](renders/blueprint.svg)

![Zero-Custom-PCB Wiring Diagram](renders/wiring.svg)

## Why Rev H drops the custom PCB

- **Zero JLCPCB / SMT / BOM risk:** Replaces the 111-part 4-layer custom PCB,
  12V USB-C PD sink, `TAS5805M` amp, and `TCA9555` expander with 3 off-the-shelf
  modules + ~20 standard jumper wires.
- **Better Wi-Fi 6 range:** Uses a `Waveshare ESP32-C5-WIFI6-KIT-N32R8-U` with
  an **external dual-band 2.4/5 GHz IPEX FPC antenna** stuck directly to the
  inside of the rear PA12 nylon service plate, well clear of the speaker magnet
  and LCD shield.
- **Single 5V 3A USB-C supply:** Uses ReSpeaker Lite's onboard **5W JST speaker
  amp** to drive the Dayton `ND65-4` directly (no 12V PD negotiation or buck
  tree).

## Bill of Materials

| Part | Model | Notes | Est. Price (AUD) |
| --- | --- | --- | ---: |
| **MCU + Wi-Fi 6** | **Waveshare `ESP32-C5-WIFI6-KIT-N32R8-UM`** (`SKU 34456`, pre-soldered headers, `61.4 × 25.4 mm`) | 240 MHz RISC-V, **2.4 + 5 GHz Wi-Fi 6**, 32 MB flash, 8 MB PSRAM, IPEX-1 connector | ~A$24 |
| **External Antenna** | **2.4 / 5 GHz Dual-Band Adhesive FPC Antenna (IPEX-1 / u.FL)** — e.g. **Molex `146153`** or **Taoglas `FXP830`** (~3–5 dBi @ 5 GHz; avoid 2.4 GHz-only FPCs) | Adheres flat to upper-left inner rear PA12 plate; keeps full 5 GHz Wi-Fi 6 + BLE | ~A$8 |
| **Far-Field Mic + 5W Amp** | **Seeed ReSpeaker Lite (I2S / No-XIAO)** (`86 × 35 mm`) | Flash official 48 kHz I2S firmware; XMOS `XU316` AEC + onboard 5W JST speaker amp | ~A$43 |
| **Round Touch Display** | **Waveshare 1.28" Round Capacitive Touch LCD (`SKU 24155`)** | `GC9A01` 240×240 IPS + `CST816S` touch (includes 13-pin GH1.25 → DuPont harness) | ~A$24 |
| **Speaker Driver** | **Dayton Audio `ND65-4`** (`2.5"` Al cone, 4 Ω, 15W RMS) | Fits sealed `~0.39 L` effective right chamber (`Q_tc ≈ 0.94` w/ 4 g polyfil) | ~A$28 |
| **Halo Ring** | **50 mm 12-LED `SK6812RGBW` (3000K warm-white) ring** | Drops into Ø 51.0 mm recess behind frosted SLA diffuser (`3` wires) | ~A$6 |
| **Tactile Controls** | **Alps `EC11E`** (`7 mm` M7 bushing, `6 mm` D-shaft) + **miniature panel-mount SPDT slide switch (`SS-12D00G3`)** | Volume/PTT dial in airtight top-right pocket; physical mute slider on left wall | ~A$8 |
| **Power & Fasteners** | Panel-mount **90° USB-C extender** (bolts to rear plate → plugs into ESP32-C5 USB-C), **5V 3A USB-C PSU**, female-to-female DuPont jumpers, `2 mm` silicone O-ring cord, `2 mm` EPDM driver gasket, neoprene mic washers, `4 g` polyfil, neutral-cure RTV silicone, `12× M3×4×5` heat-set inserts, `M3×8` & `M3×6` screws, `2× M2×6` screws (mute switch), `4× Ø12 mm` silicone feet | Core Electronics / Jaycar / Bunnings | ~A$22 |
| **3D-Printed Enclosure** | JLC3DP: `01`, `02` in **SLA 8001 Clear (dyed dark smoked walnut satin)** or **CNC Frosted Smoked-Walnut Polycarbonate** (opaque alt: **MJF PA12 Matte Black**); `03` in **SLA 8001 Frosted**; `04` in **CNC 6061 Silver Anodized Al**; `05` in **Signal Orange**; `06`, `07` in **MJF PA12 Black** | 100% pure-Bloodshot SDF/procedural CAD via [bloodshot/lark_puck.blood](bloodshot/lark_puck.blood) (`GLB` + watertight `STL`; `--set smoke_shell=false` for matte black) | ~A$50 |

## Pin-to-Pin Wiring (Waveshare `ESP32-C5-WIFI6-KIT`)

Zero GPIO expanders, zero boot-strapping conflicts, and zero external resistors
(uses internal pull-ups on the encoder, ReSpeaker's I2C pull-ups, and the
Waveshare board's onboard `100 kΩ` pull-down on `GPIO6` when wall-powered
without a LiPo):

| Peripheral | Signal | ESP32-C5 Pin | Notes |
| --- | --- | --- | --- |
| **Shared I2C** | `SDA` / `SCL` | `GPIO0` / `GPIO1` | Connects to ReSpeaker `D4`/`D5` (`0x42`/`0x18`) + Waveshare LCD Touch `SDA`/`SCL` (`0x15`) + optional Qwiic `AHT20`/`BH1750` |
| **ReSpeaker Lite I2S** | `BCLK` / `WS` / `MIC` / `SPK` | `GPIO8` / `GPIO9` / `GPIO23` / `GPIO24` | `D9 (BCLK)`, `D8 (WS)`, `D7 (XMOS→ESP)`, `D6 (ESP→XMOS)`, plus `5V` & `GND` (8 wires total) |
| **Dayton `ND65-4`** | `SPK+` / `SPK-` | ReSpeaker 2-pin JST | Route 2-pin JST through bulkhead grommet and seal with RTV silicone |
| **Waveshare 1.28" LCD** | `CLK` / `DIN` / `CS` / `DC` / `BL` | `GPIO10` / `GPIO7` / `GPIO25` / `GPIO4` / `GPIO5` | Tie `LCD_RST` + `TP_RST` to board `EN/RST`; power from `3V3` & `GND` |
| **50 mm SK6812 Ring** | `DIN` / `5V` / `GND` | `GPIO27` / `5V` / `GND` | 3 wires; sits in Ø 51 mm seat behind frosted halo diffuser |
| **Alps `EC11E` Dial** | `A` / `B` / `SW` / `COM` | `GPIO2` / `GPIO3` / `GPIO28` / `GND` | Hardware PCNT on `GPIO2/3`; `SW` (`GPIO28`) doubles as recovery BOOT if held on plug-in |
| **Mute Slide Switch** | `COM` / `NO` / `NC` | `GPIO6` / `3V3` / `GND` | `HIGH` = muted, `LOW` = live; firmware mutes mic & sends XMOS I2C mute |

## 3D-Printed Parts & Regeneration

All 7 watertight printable STLs, the multi-material 3D viewer assembly
([cad/lark_puck_rev_h.glb.gz](cad/lark_puck_rev_h.glb.gz)), and both OpenPBR
Vulkan GPU studio renders (`renders/puck_hero.jpg` and
`renders/puck_exploded.jpg`) are generated directly from a single pure-Blood
[Bloodshot](https://github.com/anomalyco/bloodshot) scene
([bloodshot/lark_puck.blood](bloodshot/lark_puck.blood)) — zero Python and zero
OpenCASCADE — with continuous `R=2.8 mm` 3D perimeter edge fillets, `45°`
machined twin-circle bezel chamfers, and an integral Dieter Rams hexagonal
honeycomb grille:

- `01_unibody_monolith.stl.gz` (`gunzip` before JLC3DP upload) — seamless 18°
  filleted Braun shell (`3.2 mm` MJF PA12 walls, `3.5 mm` acoustic bulkhead with
  `2.0 mm` internal stress-relief fillets, `6.0 mm` pitch / `1.8 mm` bridge
  Dieter Rams hex grille, `12×` `Ø8.4 mm` M3×4×5 brass heat-set insert bosses
  with `Ø4.2 mm` pilot bores, airtight `EC11E` encoder isolation cup, `ESP32-C5`
  floor cradle rails with `0.4 mm` clearance, `SS-12D00G3` M2 mute bosses, and
  open rear bay for 100% unfused PA12 powder escape).
- `02_rear_service_plate.stl` — flush MJF PA12 service plate (`0.35 mm` radial
  clearance in rear rabbet), continuous `1.9 × 1.45 mm` groove for `Ø2.0 mm`
  silicone O-ring cord, vertical bulkhead acoustic seal rib, `4×` 90° DIN 7991
  M3 flush countersinks, USB-C extender cutout + `2× M2.5` holes, and flat
  upper-left inner zone for the adhesive 2.4/5 GHz FPC antenna.
- `03_screen_halo_diffuser.stl` — stepped `Ø54.8 mm` (`0.30 mm` clearance)
  frosted JLC3DP SLA 8001 optical diffuser ring (`>= 1.6 mm` wall).
- `04_knurled_volume_knob.stl` — 24-flute `Ø22 × 10.5 mm` dial with concave
  finger dish, `Ø2.2 mm` top index dot recess, and `Ø6.25 mm` D-shaft blind bore
  for Alps `EC11E` (JLC CNC 6061 bead-blasted silver anodized Al or MJF PA12).
- `05_braun_mute_slider_cap.stl` — tactile Signal-Orange slider cap (`0.4 mm`
  slot running clearance + `2.3 × 2.3 mm` rear `SS-12D00G3` stem pocket).
- `06_respeaker_clamp_bar.stl` — rib-stiffened `44 × 12 × 3.2 mm` MJF PA12
  clamp beam with `2× Ø3.4 mm` M3 clearance holes (`34 mm` pitch).
- `07_lcd_ring_strap.stl` — rib-stiffened `68 × 11 × 3.0 mm` MJF PA12 bridge
  with central `Ø14 mm` LCD pad and `2× Ø3.4 mm` M3 clearance holes (`58 mm`
  pitch).

### JLC3DP DFM Checklist

- **Dark Smoked Walnut Translucent Shell (`01`, `02` — SLA 8001 Clear dyed dark
  smoked walnut satin, or CNC Frosted Smoked-Walnut Polycarbonate; opaque alt:
  MJF PA12 Black):**
  `3.2 mm` walls (`>= 1.5 mm` min), `1.8 mm` grille bridges (`>= 1.2 mm` min),
  `0.35–0.40 mm` mating clearances, `Ø8.4 mm` boss OD around `Ø4.2 mm` M3×4×5
  brass insert pilots (`2×` insert OD — **epoxy/press-fit** inserts in thermoset
  SLA 8001 or order JLC3DP factory-installed M3 inserts; **heat-set** in MJF
  PA12 / CNC polycarbonate), `2.0 mm` internal fillets to prevent warpage, zero
  enclosed powder/resin cavities.
- **Internal Clamps (`06`, `07` — MJF PA12 Matte Black):** `3.0–3.2 mm` beam
  thickness with anti-warp spine ribs and `Ø3.4 mm` M3 clearance holes.
- **SLA 8001 Clear/Frosted (`03`):** `>= 1.6 mm` wall, stepped alignment lip,
  `0.30 mm` radial pocket clearance.
- **CNC 6061 Silver Anodized (`04`):** `Ø6.25 mm` D-shaft blind bore, `0.8 mm`
  top/bottom edge chamfers, `Ø2.2 mm` recessed top index dot.

Regenerate all 7 STLs, `lark_puck_rev_h.glb.gz`, and the GPU path-traced studio
renders (`puck_hero.jpg` / `puck_exploded.jpg`) in one command (requires a
sibling `../bloodshot` checkout or `LARK_BLOODSHOT_DIR`):

```sh
./blood/bin/lark puck-render
```

## Assembly Order (~15 minutes)

1. Press `12× M3×4×5` heat-set inserts into the unibody (4 rear corners, 4
   speaker baffle, 2 ReSpeaker ceiling clamp, 2 LCD strap).
2. Glue frosted halo diffuser (`03`) flush into front left recess, drop in the
   Waveshare 1.28" LCD + 50 mm SK6812 ring, and bolt `07_lcd_ring_strap.stl`
   across the two M3 bosses.
3. Bolt the `SS-12D00G3` mute switch inside the left wall (`2× M2×6`) with the
   Signal-Orange slider cap (`05`) engaged in the slot.
4. Mount the Alps `EC11E` in the top-right pocket (route 4 wires through the
   conduit into the left bay and seal the conduit with RTV silicone) and press
   on the knurled dial (`04`).
5. Bolt the Dayton `ND65-4` + 2 mm EPDM gasket into the right chamber, pass its
   2-pin JST lead through the bulkhead grommet, seal the grommet with RTV
   silicone, and add ~4 g loose polyfil.
6. Lift ReSpeaker Lite (with neoprene mic washers) into the top-left ceiling
   cradle, bolt `06_respeaker_clamp_bar.stl`, and plug in the Dayton speaker
   JST.
7. Drop the `Waveshare ESP32-C5-WIFI6-KIT-N32R8-UM` into the left-bay floor
   cradle, connect the jumper harness per the table above, plug in the USB-C
   extender, and snap the IPEX dual-band FPC antenna onto the module.
8. Stick the FPC antenna flat onto the upper-left inside of the rear service
   plate (`02`), seat the `2 mm` silicone O-ring cord, and close with `4× M3×8`
   countersunk screws.
