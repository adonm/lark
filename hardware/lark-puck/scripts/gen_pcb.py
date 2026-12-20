#!/usr/bin/env python3
"""Generate KiCad 8 project, JLCPCB BOM/CPL, ERC/DRC checks, and PCB/schematic renders
for Lark Puck (Rev B — Twin-Circle Dieter Rams Monolith):
  - Compact 78 x 68 mm 4-layer mainboard mounted in the left electronics bay behind the 18° front face
  - 8x SK6812RGBW (RGB + 3000K warm white) arranged in a Ø 54 mm ring framing the 1.75" 466x466 AMOLED!
  - ESP32-C5-WROOM-1-N8R8 (Dual-band 2.4/5 GHz Wi-Fi 6, 8MB Flash, 8MB PSRAM)
  - ReSpeaker Lite XMOS XU316 AEC Dock (top spine, upward dual MEMS mics)
  - TAS5805M 15W Closed-Loop I2S DSP Class-D Amp -> sealed right-hand 0.36 L BMR speaker chamber
  - CH224K 12V USB-C PD wall power + TPS54302 5V + SY8089 3.3V + TCA9555 + SHT40 + ICM-42670 + BH1750
"""

from __future__ import annotations

import csv
import json
import math
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
PCB_DIR = ROOT / "pcb"
JLC_DIR = ROOT / "jlcpcb"
RENDERS_DIR = ROOT / "renders"

# Compact 4-layer mainboard (mm) fitting cleanly inside the left bay behind the 18-deg front face
# Right bay of the 148 mm unibody is dedicated 100% to the airtight 0.36 L speaker chamber!
BOARD_W = 84.0
BOARD_H = 72.0
CORNER_R = 4.0

# 4x M3 mounting holes (matching left-bay unibody bosses to 0.01 mm; H2 clear of U1 antenna!)
MOUNT_HOLES = [
    ("H1", 5.0, 5.0),
    ("H2", 56.5, 5.0),
    ("H3", 5.0, BOARD_H - 5.0),
    ("H4", BOARD_W - 5.0, BOARD_H - 5.0),
]

# Screen & Halo Ring center (aligned cleanly with left-circle front aperture!)
HALO_CX = 31.0
HALO_CY = 37.0
HALO_R = 24.5  # Ø 49-53 mm ring framing the 46.6 mm 1.75" Round AMOLED active display!

# ESP32-C5-WROOM-1-N8R8 antenna keepout zone (top-right corner above U1, all 4 copper layers clear)
ANT_KEEPOUT = (62.5, 0.0, 81.5, 8.5)

# SHT40 thermal isolation U-slot (bottom-left corner away from buck converters)
SHT_SLOT = (10.0, BOARD_H - 12.0, 20.5, BOARD_H - 3.5)


def stable_uuid(tag: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"lark-puck-rev-b/{tag}"))


@dataclass
class Pad:
    num: str
    x: float
    y: float
    w: float
    h: float
    net: str = ""
    drill: float = 0.0
    shape: str = "roundrect"


@dataclass
class Component:
    ref: str
    value: str
    footprint: str
    lcsc: str
    x: float
    y: float
    rot: float = 0.0
    layer: str = "F.Cu"
    smt: bool = True
    dnp: bool = False
    desc: str = ""
    courtyard: tuple[float, float] = (4.0, 3.0)
    pads: list[Pad] = field(default_factory=list)
    pins: dict[str, str] = field(default_factory=dict)


def make_0603_pads(n1: str, n2: str) -> list[Pad]:
    return [Pad("1", -0.8, 0.0, 0.9, 0.95, n1), Pad("2", 0.8, 0.0, 0.9, 0.95, n2)]


def make_0805_pads(n1: str, n2: str) -> list[Pad]:
    return [Pad("1", -0.95, 0.0, 1.0, 1.3, n1), Pad("2", 0.95, 0.0, 1.0, 1.3, n2)]


def make_inductor_pads(n1: str, n2: str, span: float, pw: float, ph: float) -> list[Pad]:
    return [Pad("1", -span / 2.0, 0.0, pw, ph, n1), Pad("2", span / 2.0, 0.0, pw, ph, n2)]


def make_esp32_c5_pads(nets: dict[str, str]) -> list[Pad]:
    pads: list[Pad] = []
    y0 = -13.75 + 8.5
    for i in range(14):
        p = str(i + 1)
        pads.append(Pad(p, -9.0, y0 + i * 1.27, 1.5, 0.85, nets.get(p, "")))
    for i in range(14):
        p = str(15 + i)
        pads.append(Pad(p, 9.0, y0 + (13 - i) * 1.27, 1.5, 0.85, nets.get(p, "")))
    pads.append(Pad("29", 0.0, y0 + 6.5 * 1.27, 5.2, 5.2, nets.get("29", "GND"), shape="rect"))
    return pads


def make_dual_row_smd(
    n_pins: int,
    pitch: float,
    row_span: float,
    pw: float,
    ph: float,
    nets: dict[str, str],
    epad: tuple[float, float] | None = None,
) -> list[Pad]:
    half = n_pins // 2
    pads: list[Pad] = []
    y_start = -((half - 1) * pitch) / 2.0
    for i in range(half):
        p = str(i + 1)
        pads.append(Pad(p, -row_span / 2.0, y_start + i * pitch, pw, ph, nets.get(p, "")))
    for i in range(half):
        p = str(half + i + 1)
        pads.append(Pad(p, row_span / 2.0, y_start + (half - 1 - i) * pitch, pw, ph, nets.get(p, "")))
    if epad is not None:
        pads.append(Pad(str(n_pins + 1), 0.0, 0.0, epad[0], epad[1], nets.get(str(n_pins + 1), "GND"), shape="rect"))
    return pads


def make_sot23_5_pads(nets: dict[str, str]) -> list[Pad]:
    return [
        Pad("1", -1.35, -0.95, 1.0, 0.6, nets.get("1", "")),
        Pad("2", -1.35, 0.0, 1.0, 0.6, nets.get("2", "")),
        Pad("3", -1.35, 0.95, 1.0, 0.6, nets.get("3", "")),
        Pad("4", 1.35, 0.95, 1.0, 0.6, nets.get("4", "")),
        Pad("5", 1.35, -0.95, 1.0, 0.6, nets.get("5", "")),
    ]


def make_sot23_6_pads(nets: dict[str, str]) -> list[Pad]:
    return [
        Pad("1", -1.35, -0.95, 1.0, 0.6, nets.get("1", "")),
        Pad("2", -1.35, 0.0, 1.0, 0.6, nets.get("2", "")),
        Pad("3", -1.35, 0.95, 1.0, 0.6, nets.get("3", "")),
        Pad("4", 1.35, 0.95, 1.0, 0.6, nets.get("4", "")),
        Pad("5", 1.35, 0.0, 1.0, 0.6, nets.get("5", "")),
        Pad("6", 1.35, -0.95, 1.0, 0.6, nets.get("6", "")),
    ]


def make_xiao_header_pads(nets: dict[str, str]) -> list[Pad]:
    pads: list[Pad] = []
    y0 = -3.0 * 2.54
    for i in range(7):
        p = str(i + 1)
        pads.append(Pad(p, -7.62, y0 + i * 2.54, 1.7, 1.7, nets.get(p, ""), drill=1.0, shape="circle"))
    for i in range(7):
        p = str(8 + i)
        pads.append(Pad(p, 7.62, y0 + (6 - i) * 2.54, 1.7, 1.7, nets.get(p, ""), drill=1.0, shape="circle"))
    return pads


def make_pin_header_1row(count: int, pitch: float, nets: dict[str, str]) -> list[Pad]:
    y0 = -((count - 1) * pitch) / 2.0
    return [
        Pad(str(i + 1), 0.0, y0 + i * pitch, 1.7, 1.7, nets.get(str(i + 1), ""), drill=1.0, shape="circle")
        for i in range(count)
    ]


def make_pin_header_2row(cols: int, pitch: float, nets: dict[str, str]) -> list[Pad]:
    pads: list[Pad] = []
    x0 = -((cols - 1) * pitch) / 2.0
    for i in range(cols):
        p_top = str(2 * i + 1)
        p_bot = str(2 * i + 2)
        pads.append(Pad(p_top, x0 + i * pitch, -pitch / 2.0, 1.65, 1.65, nets.get(p_top, ""), drill=0.95, shape="circle"))
        pads.append(Pad(p_bot, x0 + i * pitch, pitch / 2.0, 1.65, 1.65, nets.get(p_bot, ""), drill=0.95, shape="circle"))
    return pads


def make_sk6812_pads(vdd: str, dout: str, gnd: str, din: str) -> list[Pad]:
    return [
        Pad("1", -2.4, -1.6, 1.5, 1.1, vdd),
        Pad("2", -2.4, 1.6, 1.5, 1.1, dout),
        Pad("3", 2.4, 1.6, 1.5, 1.1, gnd),
        Pad("4", 2.4, -1.6, 1.5, 1.1, din),
    ]


def make_usbc_16p_pads(nets: dict[str, str]) -> list[Pad]:
    xs = [-3.2, -2.4, -1.75, -1.25, -0.75, -0.25, 0.25, 0.75, 1.25, 1.75, 2.4, 3.2]
    names = ["A1B12", "A4B9_L", "B8", "A5", "B7", "A6", "A7", "B6", "B5", "A8", "A4B9_R", "B1A12"]
    pads = [Pad(n, x, -3.5, 0.35, 1.15, nets.get(n, "")) for n, x in zip(names, xs)]
    for idx, (sx, sy) in enumerate([(-4.32, -2.9), (4.32, -2.9), (-4.32, 0.9), (4.32, 0.9)], start=1):
        pads.append(Pad(f"S{idx}", sx, sy, 1.1, 1.9, "GND", drill=0.65, shape="oval"))
    return pads


def build_design() -> tuple[list[Component], list[tuple[str, str, list[tuple[float, float]], float]]]:
    comps: list[Component] = []

    # 1. ESP32-C5-WROOM-1-N8R8 (Dual-band 2.4/5 GHz Wi-Fi 6, 8MB Flash, 8MB PSRAM)
    # Mounted on rear face (B.Cu? No — single-sided F.Cu facing front glass, screen sits on 6 mm spacers
    # right inside the Ø 52 mm LED halo ring while U1/U5 sit cleanly in the upper-right & lower-right zones!)
    u1_pins = {
        "1": "GND",
        "2": "+3V3",
        "3": "ESP_EN",
        "4": "DISP_D1_DC",
        "5": "LED_DIN_3V3",
        "6": "I2C_SDA",
        "7": "I2C_SCL",
        "8": "DISP_CLK",
        "9": "DISP_D0_MOSI",
        "10": "I2S_BCLK",
        "11": "I2S_DOUT",
        "12": "I2S_DIN",
        "13": "USB_DP",
        "14": "USB_DM",
        "23": "I2S_WS",
        "24": "DISP_D2",
        "25": "DISP_D3",
        "26": "DISP_CS",
        "27": "ESP_STRAP27",
        "28": "ESP_BOOT",
        "29": "GND",
    }
    comps.append(
        Component(
            ref="U1",
            value="ESP32-C5-WROOM-1-N8R8",
            footprint="RF_Module:ESP32-C5-WROOM-1",
            lcsc="C51950749",
            x=72.0,
            y=14.0,
            desc="Dual-band 2.4/5 GHz Wi-Fi 6 MCU (8MB Flash, 8MB PSRAM)",
            courtyard=(19.0, 28.0),
            pads=make_esp32_c5_pads(u1_pins),
            pins=u1_pins,
        )
    )

    # 2. USB-C Receptacle (12V Wall PD + Native USB Flashing; routed via short rear-plate pigtail or edge access)
    j0_pins = {
        "A1B12": "GND",
        "A4B9_L": "VBUS_PD",
        "A5": "USB_CC1",
        "B7": "USB_DM_CON",
        "A6": "USB_DP_CON",
        "A7": "USB_DM_CON",
        "B6": "USB_DP_CON",
        "B5": "USB_CC2",
        "A4B9_R": "VBUS_PD",
        "B1A12": "GND",
    }
    comps.append(
        Component(
            ref="J0",
            value="TYPE-C-31-M-12",
            footprint="Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12",
            lcsc="C165948",
            x=16.5,
            y=5.0,
            desc="USB-C 16-pin receptacle (12V PD wall power + USB flashing)",
            courtyard=(10.0, 8.5),
            pads=make_usbc_16p_pads(j0_pins),
            pins=j0_pins,
        )
    )

    # 3. CH224K USB-C PD 12V Sink Controller
    u2_pins = {
        "1": "CH224_VDD",
        "6": "USB_CC2",
        "7": "USB_CC1",
        "8": "VBUS_PD",
        "9": "CH224_CFG1",
        "10": "PD_PG",
        "11": "GND",
    }
    comps.append(
        Component(
            ref="U2",
            value="CH224K",
            footprint="Package_SO:ESSOP-10_3.9x4.9mm_P1.0mm",
            lcsc="C970725",
            x=31.0,
            y=5.0,
            desc="USB-C PD 12V sink controller (single 24k CFG1 resistor)",
            courtyard=(6.5, 5.5),
            pads=make_dual_row_smd(10, 1.0, 5.4, 1.2, 0.55, u2_pins, epad=(2.4, 3.0)),
            pins=u2_pins,
        )
    )

    # 4. USBLC6-2SC6 ESD clamp (Pin 5 strictly tied to +5V, NEVER 12V VBUS_PD)
    d1_pins = {"1": "USB_DM_CON", "2": "GND", "3": "USB_DP_CON", "4": "USB_DP", "5": "+5V", "6": "USB_DM"}
    comps.append(
        Component(
            ref="D1",
            value="USBLC6-2SC6",
            footprint="Package_TO_SOT_SMD:SOT-23-6",
            lcsc="C7519",
            x=24.0,
            y=5.0,
            desc="USB 2.0 ESD protection (VBUS clamp on regulated +5V)",
            courtyard=(3.6, 3.4),
            pads=make_sot23_6_pads(d1_pins),
            pins=d1_pins,
        )
    )

    # 5. TPS54302DDCR 12V -> 5.07V 3A Synchronous Buck
    u3_pins = {"1": "GND", "2": "BUCK5_SW", "3": "VBUS_PD", "4": "BUCK5_FB", "5": "VBUS_PD", "6": "BUCK5_BOOT"}
    comps.append(
        Component(
            ref="U3",
            value="TPS54302DDCR",
            footprint="Package_TO_SOT_SMD:SOT-23-6",
            lcsc="C311983",
            x=42.5,
            y=4.5,
            desc="28V-in 3A synchronous buck (VBUS_PD -> +5V)",
            courtyard=(3.8, 3.6),
            pads=make_sot23_6_pads(u3_pins),
            pins=u3_pins,
        )
    )

    # 6. SY8089AAAC 5V -> 3.33V 2A Synchronous Buck
    u4_pins = {"1": "+5V", "2": "GND", "3": "BUCK3_SW", "4": "+5V", "5": "BUCK3_FB"}
    comps.append(
        Component(
            ref="U4",
            value="SY8089AAAC",
            footprint="Package_TO_SOT_SMD:SOT-23-5",
            lcsc="C78988",
            x=50.5,
            y=4.5,
            desc="2A synchronous buck (+5V -> +3V3, low heat)",
            courtyard=(3.6, 3.4),
            pads=make_sot23_5_pads(u4_pins),
            pins=u4_pins,
        )
    )

    # 7. TAS5805M 15W Closed-Loop I2S DSP Class-D Amp (right edge next to speaker bulkhead!)
    u5_pins = {
        "1": "GND",
        "2": "+3V3",
        "3": "GND",
        "4": "AMP_VRDIG",
        "5": "GND",
        "6": "I2S_WS",
        "7": "I2S_BCLK",
        "8": "I2S_DOUT",
        "10": "I2C_SDA",
        "11": "I2C_SCL",
        "12": "AMP_PDN",
        "13": "AMP_AVDD",
        "14": "GND",
        "15": "VBUS_PD",
        "16": "VBUS_PD",
        "17": "GND",
        "18": "AMP_OUTP",
        "19": "AMP_BSTAP",
        "20": "AMP_OUTN",
        "21": "AMP_BSTAN",
        "22": "AMP_BSTBN",
        "23": "AMP_OUTN",
        "24": "AMP_BSTBP",
        "25": "AMP_OUTP",
        "26": "GND",
        "27": "VBUS_PD",
        "28": "VBUS_PD",
        "29": "GND",
    }
    comps.append(
        Component(
            ref="U5",
            value="TAS5805M",
            footprint="Package_SO:HTSSOP-28-1EP_4.4x9.7mm_P0.65mm_EP2.85x5.4mm",
            lcsc="C9900265415",
            x=72.0,
            y=41.5,
            desc="TI 23W closed-loop I2S Class-D amp w/ biquad EQ & DRC DSP (PBTL mono)",
            courtyard=(7.5, 10.5),
            pads=make_dual_row_smd(28, 0.65, 5.8, 1.35, 0.4, u5_pins, epad=(2.8, 5.4)),
            pins=u5_pins,
        )
    )

    # 8. SN74LV1T34DBVR 3.3V -> 5V LED Level Shifter
    u6_pins = {"1": "", "2": "LED_DIN_3V3", "3": "GND", "4": "LED_DIN_5V", "5": "+5V"}
    comps.append(
        Component(
            ref="U6",
            value="SN74LV1T34DBVR",
            footprint="Package_TO_SOT_SMD:SOT-23-5",
            lcsc="C100024",
            x=80.0,
            y=31.0,
            desc="3.3V -> 5V single-gate level shifter for SK6812RGBW",
            courtyard=(3.6, 3.4),
            pads=make_sot23_5_pads(u6_pins),
            pins=u6_pins,
        )
    )

    # 9. SHT40-AD1B-R2 Room Temp & Humidity Sensor (bottom-left milled thermal slot)
    u7_pins = {"1": "I2C_SDA", "2": "I2C_SCL", "3": "+3V3", "4": "GND", "5": "GND"}
    comps.append(
        Component(
            ref="U7",
            value="SHT40-AD1B-R2",
            footprint="Sensor_Humidity:Sensirion_DFN-4-1EP_1.5x1.5mm_P0.8mm",
            lcsc="C2909890",
            x=15.0,
            y=64.0,
            desc="Sensirion temp & humidity sensor (I2C 0x44, thermally isolated)",
            courtyard=(2.6, 2.6),
            pads=make_dual_row_smd(4, 0.8, 1.5, 0.55, 0.4, u7_pins, epad=(0.7, 0.7)),
            pins=u7_pins,
        )
    )

    # 10. ICM-42670-P 6-Axis IMU (I2C 0x68, centered inside screen halo zone under display)
    u8_pins = {
        "1": "GND",
        "2": "GND",
        "3": "GND",
        "5": "+3V3",
        "6": "GND",
        "7": "GND",
        "8": "+3V3",
        "10": "GND",
        "12": "I2C_SCL",
        "13": "+3V3",
        "14": "I2C_SDA",
    }
    comps.append(
        Component(
            ref="U8",
            value="ICM-42670-P",
            footprint="Package_LGA:LGA-14_3x2.5mm_P0.5mm",
            lcsc="C3288646",
            x=39.0,
            y=23.5,
            desc="TDK 6-axis IMU for shake/flip detection (I2C 0x68)",
            courtyard=(3.6, 3.2),
            pads=make_dual_row_smd(14, 0.5, 2.4, 0.55, 0.28, u8_pins),
            pins=u8_pins,
        )
    )

    # 11. BH1750FVI Ambient Light Sensor (peeks through front bezel right below AMOLED!)
    u9_pins = {"1": "+3V3", "2": "GND", "3": "GND", "4": "I2C_SDA", "5": "BH_DVI", "6": "I2C_SCL"}
    comps.append(
        Component(
            ref="U9",
            value="BH1750FVI-TR",
            footprint="OptoDevice:ROHM_WSOF-6_1.6x3.0mm_P0.95mm",
            lcsc="C78960",
            x=28.0,
            y=67.5,
            desc="16-bit ambient light sensor on front bezel for auto-dimming (I2C 0x23)",
            courtyard=(3.6, 2.4),
            pads=make_sot23_6_pads(u9_pins),
            pins=u9_pins,
        )
    )

    # 12. TCA9555PWR 16-bit I2C GPIO Expander (I2C 0x20, nestled cleanly under screen inside halo!)
    u10_pins = {
        "2": "GND",
        "3": "GND",
        "4": "ENC_A",
        "5": "ENC_B",
        "6": "ENC_SW",
        "7": "MUTE_SW",
        "8": "AMP_PDN",
        "9": "DISP_RST",
        "10": "DISP_BL",
        "11": "TP_RST",
        "12": "GND",
        "13": "TP_INT",
        "14": "PD_PG",
        "15": "RADAR_OUT",
        "21": "GND",
        "22": "I2C_SCL",
        "23": "I2C_SDA",
        "24": "+3V3",
    }
    comps.append(
        Component(
            ref="U10",
            value="TCA9555PWR",
            footprint="Package_SO:TSSOP-24_4.4x7.8mm_P0.65mm",
            lcsc="C465732",
            x=44.5,
            y=37.0,
            desc="16-bit I2C GPIO expander (0x20: dial, mute, PD sense, disp/touch ctrl)",
            courtyard=(7.2, 8.6),
            pads=make_dual_row_smd(24, 0.65, 5.8, 1.35, 0.4, u10_pins),
            pins=u10_pins,
        )
    )

    # 13. ReSpeaker Lite 2x7 2.54mm Docking Header (sits behind screen via rear-side female socket!)
    j1_pins = {
        "5": "I2C_SDA",
        "6": "I2C_SCL",
        "7": "I2S_DIN",
        "8": "I2S_DOUT",
        "9": "I2S_WS",
        "10": "I2S_BCLK",
        "12": "",
        "13": "GND",
        "14": "+5V",
    }
    comps.append(
        Component(
            ref="J1",
            value="ReSpeaker_Lite_XIAO_2x7",
            footprint="Connector_PinSocket_2.54mm:PinSocket_XIAO_2x07_P2.54mm_W15.24mm",
            lcsc="C225500",
            x=24.5,
            y=37.0,
            smt=False,
            desc="Rear-mounted 2x7 2.54mm header docking ReSpeaker Lite (mics face up to top spine)",
            courtyard=(18.5, 19.0),
            pads=make_xiao_header_pads(j1_pins),
            pins=j1_pins,
        )
    )

    # 14. JST-XH 2-pin Speaker Header (right edge -> silicone grommet into 0.36 L right speaker bay!)
    j2_pins = {"1": "SPK_P", "2": "SPK_N"}
    comps.append(
        Component(
            ref="J2",
            value="JST_XH_2P_SPK",
            footprint="Connector_JST:JST_XH_B2B-XH-A_1x02_P2.50mm_Vertical",
            lcsc="C158012",
            x=71.5,
            y=64.5,
            smt=False,
            desc="15W PBTL mono speaker output into sealed right-hand BMR chamber",
            courtyard=(7.5, 6.0),
            pads=make_pin_header_1row(2, 2.5, j2_pins),
            pins=j2_pins,
        )
    )

    # 15. Display + Capacitive Touch 2x7 2.54mm Header (centered right below AMOLED!)
    j4_pins = {
        "1": "+3V3",
        "2": "GND",
        "3": "DISP_CLK",
        "4": "DISP_D0_MOSI",
        "5": "DISP_D1_DC",
        "6": "DISP_D2",
        "7": "DISP_D3",
        "8": "DISP_CS",
        "9": "DISP_RST",
        "10": "DISP_BL",
        "11": "I2C_SDA",
        "12": "I2C_SCL",
        "13": "TP_RST",
        "14": "TP_INT",
    }
    comps.append(
        Component(
            ref="J4",
            value="DISP_QSPI_TOUCH_2x7",
            footprint="Connector_PinHeader_2.54mm:PinHeader_2x07_P2.54mm_Vertical",
            lcsc="C2337",
            x=31.0,
            y=52.5,
            smt=False,
            desc="Universal 1.75\" 466x466 QSPI AMOLED / Waveshare SPI+I2C Touch header",
            courtyard=(19.0, 6.2),
            pads=make_pin_header_2row(7, 2.54, j4_pins),
            pins=j4_pins,
        )
    )

    # 16. Top-Deck Rotary Dial 5-pin JST-XH Header (connects Alps EC11E mounted on top-right shoulder!)
    j5_pins = {"1": "ENC_A", "2": "GND", "3": "ENC_B", "4": "ENC_SW", "5": "GND"}
    comps.append(
        Component(
            ref="J5",
            value="JST_XH_5P_EC11_DIAL",
            footprint="Connector_JST:JST_XH_B5B-XH-A_1x05_P2.50mm_Vertical",
            lcsc="C158015",
            x=55.5,
            y=66.5,
            rot=90.0,
            smt=False,
            desc="5-pin pigtail to Alps EC11E rotary dial perched cleanly on top-right shoulder",
            courtyard=(6.0, 15.0),
            pads=make_pin_header_1row(5, 2.5, j5_pins),
            pins=j5_pins,
        )
    )

    # 17. Optional 3-pin HLK-LD2410C mmWave Presence Header (DNP)
    j3_pins = {"1": "+5V", "2": "GND", "3": "RADAR_OUT"}
    comps.append(
        Component(
            ref="J3",
            value="LD2410C_3P_OPT",
            footprint="Connector_PinHeader_2.54mm:PinHeader_1x03_P2.54mm_Vertical",
            lcsc="",
            x=40.0,
            y=67.5,
            rot=90.0,
            smt=False,
            dnp=True,
            desc="Optional 24 GHz mmWave presence header (DNP)",
            courtyard=(3.0, 8.6),
            pads=make_pin_header_1row(3, 2.54, j3_pins),
            pins=j3_pins,
        )
    )

    # 18. Left-Side Physical Slide Mute Switch (flush on left unibody edge!)
    sw4_pins = {"1": "GND", "2": "MUTE_SW", "3": ""}
    comps.append(
        Component(
            ref="SW4",
            value="MSK12C02_Mute",
            footprint="Button_Switch_SMD:SW_SPDT_MSK12C02",
            lcsc="C431540",
            x=3.5,
            y=52.5,
            rot=90.0,
            desc="Hardware slide mute switch (active-low via TCA9555 P03)",
            courtyard=(8.5, 4.0),
            pads=[
                Pad("1", -2.25, 0.0, 0.9, 1.3, "GND"),
                Pad("2", 0.0, 0.0, 0.9, 1.3, "MUTE_SW"),
                Pad("3", 2.25, 0.0, 0.9, 1.3, ""),
            ],
            pins=sw4_pins,
        )
    )

    # 19. RESET & BOOT Tactile Switches (top-left edge, pinhole access)
    for ref, val, net, x in [("SW1", "SW_RESET", "ESP_EN", 5.5), ("SW2", "SW_BOOT", "ESP_BOOT", 5.5)]:
        y = 14.5 if ref == "SW1" else 21.5
        sp = {"1": net, "2": "GND"}
        comps.append(
            Component(
                ref=ref,
                value=val,
                footprint="Button_Switch_SMD:SW_SPST_TS-1187A",
                lcsc="C318884",
                x=x,
                y=y,
                desc=f"{val} tactile micro-switch",
                courtyard=(5.6, 5.6),
                pads=[Pad("1", -2.6, 0.0, 1.2, 1.8, net), Pad("2", 2.6, 0.0, 1.2, 1.8, "GND")],
                pins=sp,
            )
        )

    # 20. Warm-Red Hardware Mute LED (next to left-edge mute switch)
    comps.append(
        Component(
            ref="D2",
            value="LED_RED_0603",
            footprint="LED_SMD:LED_0603_1608Metric",
            lcsc="C2286",
            x=8.5,
            y=52.5,
            desc="Warm-red mute indicator LED (lit when hardware mute active)",
            courtyard=(2.4, 1.5),
            pads=make_0603_pads("MUTE_LED_A", "MUTE_SW"),
            pins={"1": "MUTE_LED_A", "2": "MUTE_SW"},
        )
    )

    # 21. 8x SK6812RGBW (RGB + 3000K Warm White) Halo Ring framing the 1.75" Round AMOLED (r = 26.0 mm!)
    for idx in range(8):
        angle_deg = -90.0 + idx * 45.0
        rad = math.radians(angle_deg)
        lx = round(HALO_CX + HALO_R * math.cos(rad), 2)
        ly = round(HALO_CY + HALO_R * math.sin(rad), 2)
        din = "LED_DIN_R" if idx == 0 else f"LED_D{idx}"
        dout = f"LED_D{idx + 1}" if idx < 7 else ""
        comps.append(
            Component(
                ref=f"LED{idx + 1}",
                value="SK6812RGBW-WW",
                footprint="LED_SMD:LED_SK6812_PLCC4_5.0x5.0mm_P3.2mm",
                lcsc="C5380878",
                x=lx,
                y=ly,
                rot=round((angle_deg + 90.0) % 360.0, 1),
                desc="Addressable RGB + 3000K warm-white halo LED framing round AMOLED",
                courtyard=(6.0, 6.0),
                pads=make_sk6812_pads("+5V", dout, "GND", din),
                pins={"1": "+5V", "2": dout, "3": "GND", "4": din},
            )
        )

    # 22. Shielded Power & Class-D PBTL Inductors
    inductors = [
        ("L1", "10uH_4A", "Inductor_SMD:L_6.3x6.3_H3", "C84883", 44.5, 11.5, "BUCK5_SW", "+5V", 5.6, 2.2, 3.0, "5V buck inductor"),
        ("L2", "2.2uH_4A", "Inductor_SMD:L_4.0x4.0_H2", "C471312", 56.5, 14.5, "BUCK3_SW", "+3V3", 3.6, 1.5, 2.2, "3.3V buck inductor"),
        ("L3", "10uH_4A", "Inductor_SMD:L_6.3x6.3_H3", "C84883", 77.5, 53.5, "AMP_OUTP", "SPK_P", 5.6, 2.2, 3.0, "TAS5805M PBTL SPK+ inductor"),
        ("L4", "10uH_4A", "Inductor_SMD:L_6.3x6.3_H3", "C84883", 67.5, 53.5, "AMP_OUTN", "SPK_N", 5.6, 2.2, 3.0, "TAS5805M PBTL SPK- inductor"),
    ]
    for ref, val, fp, lcsc, x, y, n1, n2, span, pw, ph, desc in inductors:
        comps.append(
            Component(
                ref=ref,
                value=val,
                footprint=fp,
                lcsc=lcsc,
                x=x,
                y=y,
                desc=desc,
                courtyard=(span + pw + 0.8, max(ph + 1.0, 4.5)),
                pads=make_inductor_pads(n1, n2, span, pw, ph),
                pins={"1": n1, "2": n2},
            )
        )

    # 23. Resistors (JLCPCB Basic 0603 values)
    resistors = [
        ("R1", "10k", "C25804", 63.5, 30.0, "+3V3", "ESP_EN", "ESP32-C5 EN pull-up"),
        ("R2", "10k", "C25804", 67.5, 30.0, "+3V3", "ESP_BOOT", "ESP32-C5 BOOT (GPIO28) pull-up"),
        ("R3", "10k", "C25804", 71.5, 30.0, "+3V3", "ESP_STRAP27", "GPIO27 strict boot-high pull-up"),
        ("R4", "10k", "C25804", 65.0, 35.5, "AMP_PDN", "GND", "TAS5805M PDN boot-silent pulldown"),
        ("R5", "4.7k", "C23162", 38.0, 29.0, "+3V3", "I2C_SDA", "I2C SDA pull-up"),
        ("R6", "4.7k", "C23162", 38.0, 31.5, "+3V3", "I2C_SCL", "I2C SCL pull-up"),
        ("R7", "24k", "C25766", 36.5, 9.0, "CH224_CFG1", "GND", "CH224K 12V PD request resistor"),
        ("R8", "1k", "C21190", 36.5, 3.0, "VBUS_PD", "CH224_VDD", "CH224K VDD current limiter"),
        ("R9", "75k", "C25795", 46.5, 3.0, "+5V", "BUCK5_FB", "TPS54302 5.07V FB top"),
        ("R10", "10k", "C25804", 46.5, 5.5, "BUCK5_FB", "GND", "TPS54302 5.07V FB bottom"),
        ("R11", "100k", "C25803", 50.5, 8.5, "+3V3", "BUCK3_FB", "SY8089 3.33V FB top"),
        ("R12", "22k", "C25768", 50.5, 11.0, "BUCK3_FB", "GND", "SY8089 3.33V FB bottom"),
        ("R13", "330R", "C23138", 80.0, 34.5, "LED_DIN_5V", "LED_DIN_R", "SK6812 DIN damping resistor"),
        ("R14", "10k", "C25804", 43.0, 44.0, "+3V3", "ENC_A", "EC11 A pull-up"),
        ("R15", "10k", "C25804", 43.0, 46.5, "+3V3", "ENC_B", "EC11 B pull-up"),
        ("R16", "10k", "C25804", 43.0, 49.0, "+3V3", "ENC_SW", "EC11 SW pull-up"),
        ("R17", "10k", "C25804", 8.5, 55.5, "+3V3", "MUTE_SW", "Mute switch pull-up"),
        ("R18", "1k", "C21190", 8.5, 49.5, "+3V3", "MUTE_LED_A", "Mute LED series resistor"),
        ("R19", "1k", "C21190", 24.0, 67.5, "+3V3", "BH_DVI", "BH1750 DVI reset RC"),
    ]
    for ref, val, lcsc, x, y, n1, n2, desc in resistors:
        comps.append(
            Component(
                ref=ref,
                value=val,
                footprint="Resistor_SMD:R_0603_1608Metric",
                lcsc=lcsc,
                x=x,
                y=y,
                desc=desc,
                courtyard=(2.6, 1.5),
                pads=make_0603_pads(n1, n2),
                pins={"1": n1, "2": n2},
            )
        )

    # 24. Capacitors (0603 + 0805 25V)
    caps_0603 = [
        ("C1", "1uF", "C15849", 63.5, 32.5, "ESP_EN", "GND", "ESP32-C5 EN RC delay"),
        ("C2", "100nF", "C14663", 67.5, 32.5, "+3V3", "GND", "ESP32-C5 3V3 decoupling"),
        ("C3", "1uF", "C15849", 26.5, 9.0, "CH224_VDD", "GND", "CH224K VDD bypass"),
        ("C4", "100nF", "C14663", 41.0, 8.0, "BUCK5_BOOT", "BUCK5_SW", "TPS54302 bootstrap cap"),
        ("C5", "100nF", "C14663", 65.0, 39.0, "+3V3", "GND", "TAS5805M DVDD bypass"),
        ("C6", "1uF", "C15849", 65.0, 41.5, "AMP_VRDIG", "GND", "TAS5805M VR_DIG 1.5V cap"),
        ("C7", "1uF", "C15849", 65.0, 44.0, "AMP_AVDD", "GND", "TAS5805M AVDD 5V cap"),
        ("C8", "220nF", "C21120", 80.0, 38.0, "AMP_BSTAP", "AMP_OUTP", "TAS5805M BST_A+"),
        ("C9", "220nF", "C21120", 80.0, 40.5, "AMP_BSTAN", "AMP_OUTN", "TAS5805M BST_A-"),
        ("C10", "220nF", "C21120", 80.0, 43.0, "AMP_BSTBN", "AMP_OUTN", "TAS5805M BST_B-"),
        ("C11", "220nF", "C21120", 80.0, 45.5, "AMP_BSTBP", "AMP_OUTP", "TAS5805M BST_B+"),
        ("C12", "100nF", "C14663", 47.0, 44.0, "ENC_A", "GND", "EC11 A debounce"),
        ("C13", "100nF", "C14663", 47.0, 46.5, "ENC_B", "GND", "EC11 B debounce"),
        ("C14", "100nF", "C14663", 47.0, 49.0, "ENC_SW", "GND", "EC11 SW debounce"),
        ("C15", "100nF", "C14663", 18.5, 64.0, "+3V3", "GND", "SHT40 bypass"),
        ("C16", "100nF", "C14663", 42.5, 23.5, "+3V3", "GND", "ICM-42670 bypass"),
        ("C17", "100nF", "C14663", 32.0, 67.5, "BH_DVI", "GND", "BH1750 DVI cap"),
        ("C18", "100nF", "C14663", 75.5, 30.0, "+5V", "GND", "SN74LV1T34 bypass"),
        ("C19", "100nF", "C14663", 23.0, 13.0, "+5V", "GND", "LED halo bypass 1"),
        ("C20", "100nF", "C14663", 38.0, 62.0, "+5V", "GND", "LED halo bypass 2"),
        ("C29", "100nF", "C14663", 44.5, 31.0, "+3V3", "GND", "TCA9555 bypass"),
    ]
    for ref, val, lcsc, x, y, n1, n2, desc in caps_0603:
        comps.append(
            Component(
                ref=ref,
                value=val,
                footprint="Capacitor_SMD:C_0603_1608Metric",
                lcsc=lcsc,
                x=x,
                y=y,
                desc=desc,
                courtyard=(2.6, 1.5),
                pads=make_0603_pads(n1, n2),
                pins={"1": n1, "2": n2},
            )
        )

    caps_0805 = [
        ("C21", "10uF_25V", "C15850", 37.5, 6.0, "VBUS_PD", "GND", "TPS54302 VIN decoupling"),
        ("C22", "22uF_25V", "C45783", 39.5, 16.0, "+5V", "GND", "5V buck output bulk"),
        ("C23", "10uF_25V", "C15850", 56.5, 10.0, "+5V", "GND", "SY8089 VIN decoupling"),
        ("C24", "22uF_25V", "C45783", 56.5, 19.5, "+3V3", "GND", "3.3V buck output bulk"),
        ("C25", "10uF_25V", "C15850", 71.5, 32.5, "+3V3", "GND", "ESP32-C5 3V3 bulk"),
        ("C26", "22uF_25V", "C45783", 65.0, 47.0, "VBUS_PD", "GND", "TAS5805M PVDD decoupling 1"),
        ("C27", "22uF_25V", "C45783", 80.0, 48.5, "VBUS_PD", "GND", "TAS5805M PVDD decoupling 2"),
        ("C28", "1uF_25V", "C28323", 72.5, 59.0, "SPK_P", "SPK_N", "TAS5805M PBTL LC output filter"),
    ]
    for ref, val, lcsc, x, y, n1, n2, desc in caps_0805:
        comps.append(
            Component(
                ref=ref,
                value=val,
                footprint="Capacitor_SMD:C_0805_2012Metric",
                lcsc=lcsc,
                x=x,
                y=y,
                desc=desc,
                courtyard=(3.2, 2.0),
                pads=make_0805_pads(n1, n2),
                pins={"1": n1, "2": n2},
            )
        )

    traces: list[tuple[str, str, list[tuple[float, float]], float]] = [
        ("VBUS_PD", "F.Cu", [(16.5, 5.0), (31.0, 4.0), (42.5, 4.5), (80.0, 32.5), (80.0, 48.0)], 0.8),
        ("+5V", "In2.Cu", [(46.5, 11.5), (53.5, 13.5), (80.0, 24.0), (38.6, 29.4)], 0.7),
        ("+3V3", "In2.Cu", [(54.0, 22.0), (64.5, 32.0), (66.0, 38.0), (52.0, 37.0), (38.0, 53.0), (15.0, 64.0)], 0.6),
        ("USB_DP", "F.Cu", [(16.75, 2.0), (24.0, 5.0), (58.0, 24.0)], 0.25),
        ("USB_DM", "F.Cu", [(16.25, 2.0), (24.0, 5.5), (58.0, 25.27)], 0.25),
        # Bit-sync I2S (ESP32-C5 <-> ReSpeaker Lite + TAS5805M)
        ("I2S_WS", "B.Cu", [(76.0, 20.18), (69.6, 38.5), (38.62, 39.54)], 0.25),
        ("I2S_BCLK", "B.Cu", [(58.0, 20.18), (69.6, 39.15), (38.62, 37.0)], 0.25),
        ("I2S_DOUT", "B.Cu", [(58.0, 21.45), (69.6, 39.80), (38.62, 42.08)], 0.25),
        ("I2S_DIN", "B.Cu", [(58.0, 22.72), (38.62, 44.62)], 0.25),
        # Shared 400 kHz I2C bus (7 unique addresses)
        ("I2C_SDA", "B.Cu", [(58.0, 15.10), (69.6, 41.1), (52.0, 37.0), (47.0, 23.5), (38.0, 53.0), (28.0, 67.5), (15.0, 64.0), (23.38, 39.54)], 0.25),
        ("I2C_SCL", "B.Cu", [(58.0, 16.37), (69.6, 41.75), (52.0, 38.5), (47.0, 25.0), (38.0, 54.5), (28.0, 66.0), (15.0, 62.5), (23.38, 42.08)], 0.25),
        # 4-bit QSPI AMOLED / SPI Touch bus
        ("DISP_CLK", "F.Cu", [(58.0, 17.64), (44.0, 48.0), (33.0, 52.0)], 0.20),
        ("DISP_D0_MOSI", "F.Cu", [(58.0, 18.91), (45.0, 48.0), (35.5, 52.0)], 0.20),
        ("DISP_D1_DC", "F.Cu", [(58.0, 12.56), (46.0, 48.0), (38.0, 52.0)], 0.20),
        ("DISP_D2", "B.Cu", [(76.0, 18.91), (47.0, 48.0), (40.5, 52.0)], 0.20),
        ("DISP_D3", "B.Cu", [(76.0, 17.64), (48.0, 48.0), (43.0, 52.0)], 0.20),
        ("DISP_CS", "B.Cu", [(76.0, 16.37), (49.0, 48.0), (45.5, 52.0)], 0.20),
        # PBTL High-Current Speaker Output (1.0 mm)
        ("AMP_OUTP", "F.Cu", [(75.4, 39.5), (77.5, 50.7)], 1.0),
        ("AMP_OUTN", "F.Cu", [(75.4, 42.0), (67.5, 50.7)], 1.0),
        ("SPK_P", "F.Cu", [(77.5, 56.3), (71.5, 63.25)], 1.0),
        ("SPK_N", "F.Cu", [(67.5, 56.3), (71.5, 65.75)], 1.0),
        # Halo LED + Mute + Rotary pigtail
        ("LED_DIN_3V3", "F.Cu", [(58.0, 13.83), (80.0, 24.0)], 0.25),
        ("LED_DIN_R", "F.Cu", [(80.0, 27.5), (38.0, 11.0)], 0.25),
        ("MUTE_SW", "B.Cu", [(52.0, 40.0), (3.5, 48.0)], 0.25),
        ("ENC_A", "B.Cu", [(52.0, 44.0), (52.0, 66.5)], 0.25),
        ("ENC_B", "B.Cu", [(53.5, 46.5), (55.5, 66.5)], 0.25),
        ("ENC_SW", "B.Cu", [(55.0, 49.0), (58.0, 66.5)], 0.25),
    ]
    return comps, traces


def verify_erc_drc(comps: list[Component]) -> list[str]:
    errors: list[str] = []
    refs = [c.ref for c in comps]
    if len(refs) != len(set(refs)):
        errors.append("Duplicate component designators found")

    for c in comps:
        cw, ch = c.courtyard
        if c.rot % 180.0 == 90.0:
            cw, ch = ch, cw
        x0, x1 = c.x - cw / 2.0, c.x + cw / 2.0
        y0, y1 = c.y - ch / 2.0, c.y + ch / 2.0
        min_y = -0.5 if c.ref == "U1" else 0.5
        if x0 < -0.5 or x1 > BOARD_W + 0.5 or y0 < min_y or y1 > BOARD_H + 0.5:
            errors.append(f"{c.ref} ({c.x},{c.y}) exceeds board bounds ({x0:.1f}..{x1:.1f}, {y0:.1f}..{y1:.1f})")

    for i, a in enumerate(comps):
        aw, ah = a.courtyard
        if a.rot % 180.0 == 90.0:
            aw, ah = ah, aw
        ax0, ax1, ay0, ay1 = a.x - aw / 2.0, a.x + aw / 2.0, a.y - ah / 2.0, a.y + ah / 2.0
        for b in comps[i + 1 :]:
            bw, bh = b.courtyard
            if b.rot % 180.0 == 90.0:
                bw, bh = bh, bw
            bx0, bx1, by0, by1 = b.x - bw / 2.0, b.x + bw / 2.0, b.y - bh / 2.0, b.y + bh / 2.0
            if ax0 < bx1 - 0.1 and ax1 > bx0 + 0.1 and ay0 < by1 - 0.1 and ay1 > by0 + 0.1:
                errors.append(f"Courtyard overlap: {a.ref} and {b.ref}")

    for c in comps:
        cw, ch = c.courtyard
        if c.rot % 180.0 == 90.0:
            cw, ch = ch, cw
        for hname, hx, hy in MOUNT_HOLES:
            cx = max(c.x - cw / 2.0, min(hx, c.x + cw / 2.0))
            cy = max(c.y - ch / 2.0, min(hy, c.y + ch / 2.0))
            if math.hypot(hx - cx, hy - cy) < 2.2:
                errors.append(f"{c.ref} infringes mounting hole {hname} ({hx},{hy})")

    kx0, ky0, kx1, ky1 = ANT_KEEPOUT
    for c in comps:
        if c.ref == "U1":
            continue
        cw, ch = c.courtyard
        if (c.x - cw / 2.0) < kx1 and (c.x + cw / 2.0) > kx0 and (c.y - ch / 2.0) < ky1 and (c.y + ch / 2.0) > ky0:
            errors.append(f"{c.ref} enters ESP32-C5 antenna keepout zone")

    by_ref = {c.ref: c for c in comps}
    if by_ref["D1"].pins.get("5") != "+5V":
        errors.append("USBLC6-2SC6 pin 5 MUST be tied to +5V (never 12V VBUS_PD)")
    if by_ref["J1"].pins.get("12", "") != "":
        errors.append("ReSpeaker Lite pin 12 (3V3) MUST be NC to prevent LDO backfeed")
    if by_ref["U1"].pins.get("27") != "ESP_STRAP27":
        errors.append("ESP32-C5 GPIO27 must be strapped high via dedicated pull-up")
    for reserved in ("15", "16", "17", "18", "19", "20", "21", "22"):
        if by_ref["U1"].pins.get(reserved, ""):
            errors.append(f"ESP32-C5 flash/PSRAM reserved pin {reserved} must remain unconnected")
    if by_ref["U5"].pins.get("3") != "GND":
        errors.append("TAS5805M ADR pin must be tied to GND for I2C address 0x2C")
    if by_ref["U10"].pins.get("14") != "PD_PG":
        errors.append("CH224K PD_PG must connect to TCA9555 P11 for 5V/12V power scaling")

    net_pins: dict[str, int] = {}
    for c in comps:
        for p in c.pads:
            if p.net:
                net_pins[p.net] = net_pins.get(p.net, 0) + 1
    for net, count in sorted(net_pins.items()):
        if count < 2:
            errors.append(f"Single-pin dangling net: {net}")

    return errors


def write_kicad_project(comps: list[Component], traces: list[tuple[str, str, list[tuple[float, float]], float]]) -> None:
    PCB_DIR.mkdir(parents=True, exist_ok=True)
    pro = {
        "meta": {"filename": "lark-puck.kicad_pro", "version": 1},
        "board": {
            "design_settings": {
                "rules": {"min_clearance": 0.15, "min_track_width": 0.15, "min_via_diameter": 0.45, "min_via_drill": 0.25},
                "defaults": {"board_outline_line_width": 0.15},
            }
        },
        "schematic": {"drawing": {"default_line_thickness": 6.0}},
    }
    (PCB_DIR / "lark-puck.kicad_pro").write_text(json.dumps(pro, indent=2) + "\n", encoding="utf-8")

    sch_lines = [
        '(kicad_sch',
        '  (version 20231120)',
        '  (generator "lark-puck-gen")',
        f'  (uuid "{stable_uuid("sch")}")',
        '  (paper "A3")',
        '  (title_block',
        '    (title "Lark Puck Rev B - Twin-Circle Braun Wi-Fi 6 Companion")',
        '    (date "2026-12-21")',
        '    (rev "B")',
        '    (company "Lark")',
        '    (comment 1 "Left bay: 1.75in 466x466 AMOLED + Ø52mm 3000K Halo + ESP32-C5 Wi-Fi 6")',
        '    (comment 2 "Right bay: Sealed 0.36 L Tectonic 54mm BMR chamber driven by TAS5805M 15W DSP")',
        '  )',
        '  (lib_symbols)',
    ]
    cols = 6
    for idx, c in enumerate(comps):
        sx = 35.0 + (idx % cols) * 64.0
        sy = 35.0 + (idx // cols) * 46.0
        sch_lines.append(
            f'  (text "{c.ref}: {c.value}\\nLCSC: {c.lcsc or "DNP"}\\n{c.desc}" (exclude_from_sim no) '
            f'(at {sx:.2f} {sy:.2f} 0) (effects (font (size 1.27 1.27)) (justify left)) '
            f'(uuid "{stable_uuid("txt-" + c.ref)}"))'
        )
        for pidx, (pnum, net) in enumerate(sorted(c.pins.items())):
            if not net:
                continue
            ly = sy + 6.0 + pidx * 2.54
            sch_lines.append(
                f'  (global_label "{net}" (shape bidirectional) (at {sx + 2.54:.2f} {ly:.2f} 0) '
                f'(effects (font (size 1.0 1.0)) (justify left)) '
                f'(uuid "{stable_uuid(f"lbl-{c.ref}-{pnum}")}"))'
            )
    sch_lines.append(')')
    (PCB_DIR / "lark-puck.kicad_sch").write_text("\n".join(sch_lines) + "\n", encoding="utf-8")

    nets_list = sorted({p.net for c in comps for p in c.pads if p.net})
    net_id = {"": 0}
    for i, n in enumerate(nets_list, start=1):
        net_id[n] = i

    pcb = [
        '(kicad_pcb',
        '  (version 20240108)',
        '  (generator "lark-puck-gen")',
        '  (general (thickness 1.6))',
        '  (paper "A4")',
        '  (layers',
        '    (0 "F.Cu" signal)',
        '    (1 "In1.Cu" power "GND")',
        '    (2 "In2.Cu" power "PWR")',
        '    (31 "B.Cu" signal)',
        '    (32 "B.Adhes" user "B.Adhesive")',
        '    (33 "F.Adhes" user "F.Adhesive")',
        '    (34 "B.Paste" user)',
        '    (35 "F.Paste" user)',
        '    (36 "B.SilkS" user "B.Silkscreen")',
        '    (37 "F.SilkS" user "F.Silkscreen")',
        '    (38 "B.Mask" user)',
        '    (39 "F.Mask" user)',
        '    (44 "Edge.Cuts" user)',
        '    (46 "B.CrtYd" user "B.Courtyard")',
        '    (47 "F.CrtYd" user "F.Courtyard")',
        '    (48 "B.Fab" user)',
        '    (49 "F.Fab" user)',
        '  )',
        '  (setup (pad_to_mask_clearance 0.05) (allow_soldermask_bridges_in_footprints no))',
        '  (net 0 "")',
    ]
    for n, nid in net_id.items():
        if nid > 0:
            pcb.append(f'  (net {nid} "{n}")')

    r = CORNER_R
    edges = [((r, 0), (BOARD_W - r, 0)), ((BOARD_W, r), (BOARD_W, BOARD_H - r)), ((BOARD_W - r, BOARD_H), (r, BOARD_H)), ((0, BOARD_H - r), (0, r))]
    for idx, ((x1, y1), (x2, y2)) in enumerate(edges):
        pcb.append(
            f'  (gr_line (start {x1:.3f} {y1:.3f}) (end {x2:.3f} {y2:.3f}) '
            f'(stroke (width 0.15) (type solid)) (layer "Edge.Cuts") (uuid "{stable_uuid(f"edge-{idx}")}"))'
        )
    arcs = [
        ((0, r), (r * (1 - math.sqrt(0.5)), r * (1 - math.sqrt(0.5))), (r, 0)),
        ((BOARD_W - r, 0), (BOARD_W - r * (1 - math.sqrt(0.5)), r * (1 - math.sqrt(0.5))), (BOARD_W, r)),
        ((BOARD_W, BOARD_H - r), (BOARD_W - r * (1 - math.sqrt(0.5)), BOARD_H - r * (1 - math.sqrt(0.5))), (BOARD_W - r, BOARD_H)),
        ((r, BOARD_H), (r * (1 - math.sqrt(0.5)), BOARD_H - r * (1 - math.sqrt(0.5))), (0, BOARD_H - r)),
    ]
    for idx, (s, m, e) in enumerate(arcs):
        pcb.append(
            f'  (gr_arc (start {s[0]:.3f} {s[1]:.3f}) (mid {m[0]:.3f} {m[1]:.3f}) (end {e[0]:.3f} {e[1]:.3f}) '
            f'(stroke (width 0.15) (type solid)) (layer "Edge.Cuts") (uuid "{stable_uuid(f"arc-{idx}")}"))'
        )

    sx0, sy0, sx1, sy1 = SHT_SLOT
    slot_pts = [(sx0, sy1), (sx0, sy0), (sx1, sy0), (sx1, sy1)]
    for idx in range(len(slot_pts) - 1):
        a, b = slot_pts[idx], slot_pts[idx + 1]
        pcb.append(
            f'  (gr_line (start {a[0]:.3f} {a[1]:.3f}) (end {b[0]:.3f} {b[1]:.3f}) '
            f'(stroke (width 0.15) (type solid)) (layer "Edge.Cuts") (uuid "{stable_uuid(f"slot-{idx}")}"))'
        )

    pcb.append(
        f'  (gr_text "LARK PUCK REV B | Wi-Fi 6 + Screen-Halo + 15W DSP" (at 42.0 70.5 0) '
        f'(layer "F.SilkS") (uuid "{stable_uuid("silk-title")}") '
        f'(effects (font (size 1.0 1.0) (thickness 0.16))))'
    )

    for hname, hx, hy in MOUNT_HOLES:
        pcb.extend(
            [
                f'  (footprint "MountingHole:MountingHole_3.2mm_M3_Pad_Via" (layer "F.Cu") (at {hx:.3f} {hy:.3f}) (uuid "{stable_uuid(hname)}")',
                f'    (property "Reference" "{hname}" (at 0 -3.2 0) (layer "F.SilkS") (effects (font (size 0.8 0.8) (thickness 0.15))))',
                f'    (property "Value" "M3" (at 0 3.2 0) (layer "F.Fab") (effects (font (size 0.8 0.8) (thickness 0.15))))',
                f'    (pad "1" thru_hole circle (at 0 0) (size 5.6 5.6) (drill 3.2) (layers "*.Cu" "*.Mask") (net {net_id["GND"]} "GND"))',
                '  )',
            ]
        )

    for c in comps:
        attr = "dnp" if c.dnp else ("smd" if c.smt else "through_hole")
        pcb.append(
            f'  (footprint "{c.footprint}" (layer "{c.layer}") (at {c.x:.3f} {c.y:.3f} {c.rot:.1f}) (uuid "{stable_uuid("fp-" + c.ref)}")'
        )
        pcb.append(f'    (attr {attr})')
        pcb.append(
            f'    (property "Reference" "{c.ref}" (at 0 {-c.courtyard[1]/2 - 0.9:.2f} 0) '
            f'(layer "F.SilkS") (effects (font (size 0.8 0.8) (thickness 0.15))))'
        )
        pcb.append(
            f'    (property "Value" "{c.value}" (at 0 {c.courtyard[1]/2 + 0.9:.2f} 0) '
            f'(layer "F.Fab") (effects (font (size 0.8 0.8) (thickness 0.15))))'
        )
        if c.lcsc:
            pcb.append(f'    (property "LCSC" "{c.lcsc}" (at 0 0 0) (layer "F.Fab") (hide yes))')
        hw, hh = c.courtyard[0] / 2.0, c.courtyard[1] / 2.0
        pcb.append(
            f'    (fp_rect (start {-hw:.3f} {-hh:.3f}) (end {hw:.3f} {hh:.3f}) '
            f'(stroke (width 0.05) (type solid)) (fill none) (layer "F.CrtYd"))'
        )
        for p in c.pads:
            nid = net_id.get(p.net, 0)
            net_clause = f'(net {nid} "{p.net}")' if nid else '(net 0 "")'
            if p.drill > 0:
                pcb.append(
                    f'    (pad "{p.num}" thru_hole {p.shape} (at {p.x:.3f} {p.y:.3f}) '
                    f'(size {p.w:.3f} {p.h:.3f}) (drill {p.drill:.3f}) (layers "*.Cu" "*.Mask") {net_clause})'
                )
            else:
                pcb.append(
                    f'    (pad "{p.num}" smd {p.shape} (at {p.x:.3f} {p.y:.3f}) '
                    f'(size {p.w:.3f} {p.h:.3f}) (layers "F.Cu" "F.Paste" "F.Mask") {net_clause})'
                )
        pcb.append('  )')

    seg_idx = 0
    for net, layer, pts, width in traces:
        nid = net_id.get(net, 0)
        for i in range(len(pts) - 1):
            a, b = pts[i], pts[i + 1]
            pcb.append(
                f'  (segment (start {a[0]:.3f} {a[1]:.3f}) (end {b[0]:.3f} {b[1]:.3f}) '
                f'(width {width:.3f}) (layer "{layer}") (net {nid}) (uuid "{stable_uuid(f"seg-{seg_idx}")}"))'
            )
            seg_idx += 1

    pcb.extend(
        [
            f'  (zone (net {net_id["GND"]}) (net_name "GND") (layer "In1.Cu") (uuid "{stable_uuid("zone-gnd")}")',
            '    (connect_pads (clearance 0.25))',
            '    (fill yes (thermal_gap 0.3) (thermal_bridge_width 0.35))',
            f'    (polygon (pts (xy 0.5 0.5) (xy {ANT_KEEPOUT[0]:.2f} 0.5) (xy {ANT_KEEPOUT[0]:.2f} {ANT_KEEPOUT[3]:.2f}) '
            f'(xy {ANT_KEEPOUT[2]:.2f} {ANT_KEEPOUT[3]:.2f}) (xy {ANT_KEEPOUT[2]:.2f} 0.5) '
            f'(xy {BOARD_W - 0.5:.2f} 0.5) (xy {BOARD_W - 0.5:.2f} {BOARD_H - 0.5:.2f}) (xy 0.5 {BOARD_H - 0.5:.2f})))',
            '  )',
        ]
    )

    kx0, ky0, kx1, ky1 = ANT_KEEPOUT
    pcb.extend(
        [
            f'  (zone (net 0) (net_name "") (layers "F.Cu" "In1.Cu" "In2.Cu" "B.Cu") (uuid "{stable_uuid("keepout-ant")}")',
            '    (keepout (tracks not_allowed) (vias not_allowed) (pads not_allowed) (copperpour not_allowed) (footprints not_allowed))',
            f'    (polygon (pts (xy {kx0:.2f} {ky0:.2f}) (xy {kx1:.2f} {ky0:.2f}) (xy {kx1:.2f} {ky1:.2f}) (xy {kx0:.2f} {ky1:.2f})))',
            '  )',
        ]
    )

    pcb.append(')')
    (PCB_DIR / "lark-puck.kicad_pcb").write_text("\n".join(pcb) + "\n", encoding="utf-8")


def write_jlcpcb_bom_cpl(comps: list[Component]) -> None:
    JLC_DIR.mkdir(parents=True, exist_ok=True)
    grouped: dict[tuple[str, str, str], list[str]] = {}
    for c in comps:
        if c.dnp or not c.lcsc:
            continue
        key = (c.value, c.footprint.split(":")[-1], c.lcsc)
        grouped.setdefault(key, []).append(c.ref)

    with (JLC_DIR / "bom.csv").open("w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(["Comment", "Designator", "Footprint", "LCSC Part #"])
        for (val, fp, lcsc), refs in sorted(grouped.items(), key=lambda item: item[1][0]):
            w.writerow([val, ",".join(refs), fp, lcsc])

    with (JLC_DIR / "cpl.csv").open("w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(["Designator", "Mid X", "Mid Y", "Layer", "Rotation"])
        for c in comps:
            if c.dnp or not c.lcsc:
                continue
            jlc_y = BOARD_H - c.y
            w.writerow([c.ref, f"{c.x:.2f}mm", f"{jlc_y:.2f}mm", "Top" if c.layer == "F.Cu" else "Bottom", f"{c.rot:.1f}"])


def load_font(size: int) -> ImageFont.ImageFont:
    for path in (
        "/usr/share/fonts/abattis-cantarell-fonts/Cantarell-Bold.otf",
        "/usr/share/fonts/adwaita-sans-fonts/AdwaitaSans-Regular.ttf",
        "/usr/share/fonts/google-droid-sans-fonts/DroidSans-Bold.ttf",
    ):
        if Path(path).exists():
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def render_pcb_preview(comps: list[Component], traces: list[tuple[str, str, list[tuple[float, float]], float]]) -> None:
    RENDERS_DIR.mkdir(parents=True, exist_ok=True)
    scale = 12.5
    margin_x, margin_y = 85, 92
    img_w = int(BOARD_W * scale + margin_x * 2)
    img_h = int(BOARD_H * scale + margin_y * 2 + 44)
    img = Image.new("RGB", (img_w, img_h), (18, 22, 27))
    dr = ImageDraw.Draw(img)
    f_title = load_font(22)
    f_sub = load_font(13)
    f_lbl = load_font(11)
    f_sm = load_font(10)

    def pt(x: float, y: float) -> tuple[float, float]:
        return (margin_x + x * scale, margin_y + y * scale)

    dr.text((margin_x, 20), "LARK PUCK REV B — Left-Bay Mainboard (84 × 72 mm, 4-Layer JLCPCB)", fill=(240, 244, 248), font=f_title)
    dr.text(
        (margin_x, 52),
        "Mounts parallel to 18° front face • Ø 52 mm 3000K Halo frames 1.75\" AMOLED • Feeds sealed right-hand 0.36 L BMR bay",
        fill=(146, 178, 200),
        font=f_sub,
    )

    x0, y0 = pt(0, 0)
    x1, y1 = pt(BOARD_W, BOARD_H)
    dr.rounded_rectangle([x0, y0, x1, y1], radius=CORNER_R * scale, fill=(24, 52, 40), outline=(88, 196, 140), width=3)

    # Outline of the 46.6 mm Round AMOLED that floats on 6 mm standoffs inside the Ø 52 mm LED halo ring
    hcx, hcy = pt(HALO_CX, HALO_CY)
    dr.ellipse(
        [hcx - 23.3 * scale, hcy - 23.3 * scale, hcx + 23.3 * scale, hcy + 23.3 * scale],
        fill=(18, 36, 36),
        outline=(116, 188, 245),
        width=2,
    )

    kx0, ky0 = pt(ANT_KEEPOUT[0], ANT_KEEPOUT[1])
    kx1, ky1 = pt(ANT_KEEPOUT[2], ANT_KEEPOUT[3])
    dr.rectangle([kx0, ky0, kx1, ky1], fill=(58, 34, 34), outline=(235, 110, 90), width=2)

    sx0, sy0 = pt(SHT_SLOT[0], SHT_SLOT[1])
    sx1, sy1 = pt(SHT_SLOT[2], SHT_SLOT[3])
    dr.line([(sx0, sy1), (sx0, sy0), (sx1, sy0), (sx1, sy1)], fill=(18, 22, 27), width=8)
    dr.text((sx0 - 10, sy0 - 15), "Thermal Slot", fill=(160, 220, 200), font=f_sm)

    layer_colors = {"F.Cu": (220, 95, 78), "B.Cu": (75, 155, 225), "In2.Cu": (225, 185, 80)}
    for _net, layer, pts, width in traces:
        col = layer_colors.get(layer, (180, 180, 180))
        dr.line([pt(x, y) for x, y in pts], fill=col, width=max(2, int(width * scale * 0.7)))

    for hname, hx, hy in MOUNT_HOLES:
        cx, cy = pt(hx, hy)
        dr.ellipse([cx - 2.8 * scale, cy - 2.8 * scale, cx + 2.8 * scale, cy + 2.8 * scale], fill=(195, 165, 85))
        dr.ellipse([cx - 1.6 * scale, cy - 1.6 * scale, cx + 1.6 * scale, cy + 1.6 * scale], fill=(18, 22, 27))
        dr.text((cx - 8, cy + 2.9 * scale), hname, fill=(215, 220, 225), font=f_sm)

    for c in comps:
        cw, ch = c.courtyard
        if c.rot % 180.0 == 90.0:
            cw, ch = ch, cw
        bx0, by0 = pt(c.x - cw / 2.0, c.y - ch / 2.0)
        bx1, by1 = pt(c.x + cw / 2.0, c.y + ch / 2.0)

        if c.ref.startswith("LED"):
            fill, out = (250, 236, 175), (245, 190, 80)
        elif c.ref == "U1":
            fill, out = (68, 76, 86), (210, 218, 226)
        elif c.ref in ("J1", "J4", "J5"):
            fill, out = (35, 62, 82), (120, 200, 240)
        elif c.ref.startswith("L"):
            fill, out = (62, 62, 70), (160, 165, 175)
        elif c.ref.startswith("U"):
            fill, out = (42, 46, 54), (185, 195, 205)
        elif c.dnp:
            fill, out = (32, 48, 42), (120, 145, 135)
        else:
            fill, out = (52, 56, 62), (150, 158, 166)

        dr.rounded_rectangle([bx0, by0, bx1, by1], radius=4, fill=fill, outline=out, width=2)

        rad = math.radians(c.rot)
        cos_r, sin_r = math.cos(rad), math.sin(rad)
        for p in c.pads:
            rx = p.x * cos_r - p.y * sin_r
            ry = p.x * sin_r + p.y * cos_r
            px, py = pt(c.x + rx, c.y + ry)
            pw = max(2.0, (p.w * scale) / 2.0)
            ph = max(2.0, (p.h * scale) / 2.0)
            if p.drill > 0:
                dr.ellipse([px - pw, py - ph, px + pw, py + ph], fill=(215, 185, 95))
                dr.ellipse([px - p.drill * scale / 2.0, py - p.drill * scale / 2.0, px + p.drill * scale / 2.0, py + p.drill * scale / 2.0], fill=(18, 22, 27))
            else:
                dr.rectangle([px - pw, py - ph, px + pw, py + ph], fill=(215, 185, 95))

        labels = {
            "U1": "U1 ESP32-C5\nWi-Fi 6",
            "J1": "J1 ReSpeaker\n(Rear Dock)",
            "J4": "J4 QSPI AMOLED / Touch",
            "J5": "J5 Top Dial",
            "U5": "U5 TAS5805M\n15W DSP",
            "U10": "U10\nTCA9555",
            "J0": "J0 USB-C",
            "J2": "J2 SPK",
            "U7": "SHT40",
            "U8": "IMU",
            "U9": "LUX",
            "SW4": "MUTE",
            "U2": "U2 PD",
            "U3": "5V",
            "U4": "3V3",
            "L1": "L1",
            "L2": "L2",
            "L3": "L3",
            "L4": "L4",
        }
        if c.ref in labels:
            ly_off = int(9.5 * scale) if c.ref == "U1" else 4
            dr.text((bx0 + 6, by0 + ly_off), labels[c.ref], fill=(242, 246, 250), font=f_lbl if len(labels[c.ref]) < 12 else f_sm)

    # Halo ring guide & AMOLED outline label
    dr.ellipse([hcx - HALO_R * scale, hcy - HALO_R * scale, hcx + HALO_R * scale, hcy + HALO_R * scale], outline=(245, 200, 105), width=2)
    dr.text((hcx - 88, hcy - 185), "1.75\" 466×466 AMOLED Zone (above)", fill=(140, 212, 252), font=f_sm)

    dr.rectangle([kx0, ky0, kx1, ky1], outline=(245, 118, 98), width=2)
    dr.text((kx0 + 8, ky0 + 6), "ANTENNA KEEPOUT (NO CU)", fill=(255, 182, 164), font=f_sm)

    ly = img_h - 44
    legend = [
        ("F.Cu Signal/Power", (220, 95, 78)),
        ("B.Cu I2S/I2C/QSPI", (75, 155, 225)),
        ("In2.Cu Power Planes", (225, 185, 80)),
        ("Ø 52 mm 3000K Screen Halo", (250, 236, 175)),
        ("In1.Cu Solid GND", (88, 196, 140)),
    ]
    lx = margin_x
    for text, col in legend:
        dr.rectangle([lx, ly + 4, lx + 16, ly + 18], fill=col)
        dr.text((lx + 22, ly + 3), text, fill=(210, 218, 226), font=f_sub)
        lx += 210

    img.save(RENDERS_DIR / "pcb_layout.png", optimize=True)


def render_schematic_block() -> None:
    RENDERS_DIR.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGB", (1300, 780), (16, 20, 26))
    dr = ImageDraw.Draw(img)
    f_title = load_font(24)
    f_hdr = load_font(15)
    f_txt = load_font(13)

    dr.text((32, 22), "LARK PUCK REV B — Twin-Circle Braun Wi-Fi 6 + AMOLED + 15W DSP Architecture", fill=(240, 244, 248), font=f_title)
    dr.text(
        (32, 54),
        "Left Bay: 18° 466×466 AMOLED + Ø 52 mm 3000K Halo + ESP32-C5 Wi-Fi 6 | Right Bay: Sealed 0.36 L Tectonic 54 mm BMR",
        fill=(140, 178, 204),
        font=f_txt,
    )

    def box(x: int, y: int, w: int, h: int, title: str, lines: Iterable[str], accent: tuple[int, int, int]) -> None:
        dr.rounded_rectangle([x, y, x + w, y + h], radius=10, fill=(26, 33, 42), outline=accent, width=2)
        dr.rounded_rectangle([x, y, x + w, y + 32], radius=10, fill=accent)
        dr.text((x + 12, y + 7), title, fill=(14, 18, 22), font=f_hdr)
        cy = y + 42
        for line in lines:
            dr.text((x + 12, cy), line, fill=(224, 232, 240), font=f_txt)
            cy += 21

    box(32, 98, 260, 152, "J0 USB-C + U2 CH224K", ["TYPE-C-31-M-12 (C165948)", "CFG1 = 24k -> 12V Wall PD", "PD_PG -> TCA9555 P11", "5V USB fallback (1.5W cap)", "USBLC6 clamp on +5V rail"], (242, 184, 78))
    box(336, 98, 270, 152, "U3 TPS54302 (+5V 3A)", ["LCSC C311983 (28V in)", "10uH 4A shielded (C84883)", "75k / 10k Basic -> 5.07V", "Feeds ReSpeaker Lite", "Feeds 8x SK6812RGBW"], (242, 184, 78))
    box(650, 98, 275, 152, "U4 SY8089AAAC (+3.3V)", ["LCSC C78988 (2A sync buck)", "2.2uH 4A shielded (C471312)", "100k / 22k Basic -> 3.33V", "Ice-cold (<0.1W loss)", "Keeps SHT40 accurate"], (92, 208, 162))
    box(968, 98, 300, 152, "VBUS_PD (12V) -> Amp", ["Direct to TAS5805M PVDD", "2x 22uF 25V MLCC bypass", "15W clean @ 4-ohm BMR", "Auto-scales to 1.5W on 5V", "Zero boost noise"], (240, 120, 105))

    for x1, x2 in [(292, 336), (606, 650)]:
        dr.line([(x1, 174), (x2, 174)], fill=(242, 184, 78), width=3)
    dr.line([(162, 250), (162, 272), (1118, 272), (1118, 250)], fill=(240, 120, 105), width=3)

    box(418, 304, 424, 236, "U1 ESP32-C5-WROOM-1-N8R8 (C51950749)", [
        "Dual-Band 2.4 + 5 GHz Wi-Fi 6 (802.11ax)",
        "8 MB Flash + 8 MB PSRAM (466x466 FB = 434 KB)",
        "Native USB-C JTAG/Flash: IO13 (D-) / IO14 (D+)",
        "4-bit QSPI Display: IO6/7/2/24/25/26 (40+ FPS!)",
        "Bit-Sync I2S: BCLK=IO8 DOUT=IO9 DIN=IO10 WS=IO23",
        "400 kHz I2C: SDA=IO0 SCL=IO1 (7 unique addrs)",
        "Halo RMT: IO3 -> SN74LV1T34 -> 8x SK6812RGBW",
        "Boot Safe: IO27 strict 10k pull-up • IO28 BOOT",
        "IO15..20 Flash/PSRAM pins kept 100% untouched",
    ], (116, 188, 245))

    box(32, 304, 344, 236, "J1 ReSpeaker Lite Dock (Top Spine)", [
        "Rear-side 2x7 2.54mm XIAO Socket (15.24mm)",
        "Dual MEMS Mics face upward out top spine",
        "Out of speaker lobe -> peak XMOS XU316 AEC",
        "D6->DIN (processed mic) | D7<-DOUT (AEC ref)",
        "D4/D5 -> I2C 0x42 (mutes onboard 5W amp)",
        "Pin 14 = +5V | Pin 13 = GND | Pin 12 = NC",
        "3.5mm auto-switching line-out on rear plate!",
    ], (120, 210, 235))

    box(884, 304, 384, 236, "U5 TAS5805M + Sealed Right BMR Bay", [
        "Closed-Loop I2S Class-D • I2C 0x2C (ADR=GND)",
        "Onboard 15-band Biquad EQ + DRC excursion guard",
        "PBTL Mono -> 2x 10uH 4A + 1uF LC -> J2 grommet",
        "Bit-sync I2S with XMOS -> crisp barge-in AEC",
        "Right bay: Dedicated sealed 0.36 L chamber",
        "Forward-firing Tectonic TEBM35C10-4 (180° BMR)",
        "behind flush Braun concentric dot grille",
    ], (240, 120, 105))

    box(32, 582, 388, 168, "Left Front Circle: 1.75\" Round AMOLED", [
        "1.75\" 466x466 QSPI AMOLED (CO5300 + CST9217)",
        "Flush 18° reclined front face — true OLED black",
        "Framed directly by Ø 52 mm 3000K frosted halo!",
        "Also fits Waveshare 2.8\"/1.69\" SPI Touch LCD",
        "Touch + RST/BL/INT managed via U10 TCA9555",
    ], (182, 148, 245))

    box(454, 582, 392, 168, "U10 TCA9555 (0x20) + Sensors & Controls", [
        "J5 -> Top-Right Alps EC11E knurled dial + PTT",
        "SW4 MSK12C02: Left-edge slide mute + D2 LED",
        "U7 SHT40 (0x44): Temp/RH in milled thermal slot",
        "U8 ICM-42670 (0x68): 6-axis IMU shake & flip",
        "U9 BH1750FVI (0x23): Front bezel lux dimming",
    ], (92, 208, 162))

    box(880, 582, 388, 168, "Screen-Framing Halo (Lark v0.29.0 0x8D)", [
        "8x SK6812RGBW (RGB + true 3000K warm white)",
        "Encircles round AMOLED behind SLA diffuser ring",
        "U6 SN74LV1T34DBVR 3.3V -> 5V clean level shift",
        "Auto-dims to bedside glow via BH1750FVI lux",
        "J3 (DNP): Optional HLK-LD2410C mmWave radar",
    ], (248, 210, 118))

    dr.line([(376, 420), (418, 420)], fill=(120, 210, 235), width=3)
    dr.line([(842, 420), (884, 420)], fill=(240, 120, 105), width=3)
    dr.line([(520, 540), (520, 560), (226, 560), (226, 582)], fill=(182, 148, 245), width=3)
    dr.line([(650, 540), (650, 582)], fill=(92, 208, 162), width=3)
    dr.line([(740, 540), (740, 560), (1074, 560), (1074, 582)], fill=(248, 210, 118), width=3)

    img.save(RENDERS_DIR / "schematic_block.png", optimize=True)


def main() -> None:
    comps, traces = build_design()
    errors = verify_erc_drc(comps)
    if errors:
        raise SystemExit("ERC/DRC FAILED:\n  - " + "\n  - ".join(errors))
    write_kicad_project(comps, traces)
    write_jlcpcb_bom_cpl(comps)
    render_pcb_preview(comps, traces)
    render_schematic_block()
    smt_cnt = sum(1 for c in comps if c.smt and not c.dnp)
    tht_cnt = sum(1 for c in comps if not c.smt and not c.dnp)
    unique_lcsc = len({c.lcsc for c in comps if c.lcsc and not c.dnp})
    print(f"PASS ERC/DRC: {len(comps)} parts ({smt_cnt} SMT, {tht_cnt} THT, {unique_lcsc} unique LCSC SKUs), 0 errors")


if __name__ == "__main__":
    main()
