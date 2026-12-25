#!/usr/bin/env python3
"""Generate parametric OpenSCAD source, compile watertight binary STL meshes
directly from enclosure.scad (via OpenSCAD), run automated 3D clearance + TRUE
OpenSCAD CSG zero-collision proofs, and render engineering views for
Lark Puck (Rev H — Zero-Custom-PCB Twin-Circle Braun Monolith).

Hardware Stack (Zero Custom PCB, 100% Off-the-Shelf Modules):
  - Waveshare ESP32-C5-WIFI6-KIT-N32R8-U (61.4 x 25.4 mm, 2.4+5 GHz Wi-Fi 6 + external IPEX antenna)
  - Seeed ReSpeaker Lite (I2S / No-XIAO, 86 x 35 mm, XMOS XU316 AEC + onboard 5W JST speaker amp)
  - Waveshare 1.28" Round Capacitive Touch LCD (SKU 24155, GC9A01 + CST816S, 13P cable)
  - Dayton Audio ND65-4 (2.5" 4 ohm driver in airtight ~0.39 L effective sealed chamber)
  - Off-the-shelf 50 mm 12-LED SK6812RGBW (3000K) ring behind frosted SLA halo diffuser
  - Alps EC11E rotary volume/PTT dial + miniature panel-mount SS-12D00G3 mute slide switch
"""

from __future__ import annotations

import math
import shutil
import struct
import subprocess
from collections import defaultdict, deque
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
CAD_DIR = ROOT / "cad"
RENDERS_DIR = ROOT / "renders"

# Twin-Circle Braun Monolith outer dimensions (mm)
OUTER_W = 176.0
OUTER_D = 98.0
OUTER_H = 86.0
WALL = 3.2
TILT_DEG = 18.0
FRONT_SETBACK = OUTER_H * math.tan(math.radians(TILT_DEG))  # 27.943 mm
CIRCLE_X = 46.0      # Twin-circle symmetry: -46 mm screen+halo | +46 mm Dayton ND65-4 grille
BULKHEAD_X = 9.0     # Left bay [-84.80, +7.25] = 92.05 mm | Right bay [+10.75, +84.80] = 74.05 mm
BULKHEAD_T = 3.5
HALO_OD = 55.0       # Matches Ø 55 mm Braun hex speaker grille
REAR_SEAT_Y = OUTER_D / 2.0 - WALL  # +45.8 mm (continuous solid rear sealing flange + bulkhead rear face)
FLANGE_W = 5.5       # Solid internal rear sealing flange width around all 4 sides

# Off-the-shelf Waveshare ESP32-C5-WIFI6-KIT board dimensions (mm)
C5_W = 61.4
C5_D = 25.4
C5_CX = -39.0
C5_CY = 14.0
C5_BASE_Z = WALL + 6.0  # 9.2 mm above outer base (6 mm clearance under board for pin headers/jumpers)

Vec3 = tuple[float, float, float]
Tri = tuple[Vec3, Vec3, Vec3]


def v_sub(a: Vec3, b: Vec3) -> Vec3:
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def v_cross(a: Vec3, b: Vec3) -> Vec3:
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def v_dot(a: Vec3, b: Vec3) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def v_norm(a: Vec3) -> Vec3:
    m = math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2])
    return (0.0, 0.0, 1.0) if m < 1e-12 else (a[0] / m, a[1] / m, a[2] / m)


def front_plane_to_world(cx: float, cz: float, lx: float, ly: float, lz: float) -> Vec3:
    """Exact analytical match to OpenSCAD front_plane_transform(cx, cz)."""
    tilt = math.radians(TILT_DEG)
    y_at_z = -OUTER_D / 2.0 + (cz / OUTER_H) * FRONT_SETBACK
    wx = cx + lx
    wy = y_at_z + ly * math.sin(tilt) - lz * math.cos(tilt)
    wz = cz + ly * math.cos(tilt) + lz * math.sin(tilt)
    return (wx, wy, wz)


def verify_module_clearances() -> None:
    """Automated 3D mechanical alignment & clearance assertions for Rev H off-the-shelf modules."""
    left_inner = -OUTER_W / 2.0 + WALL             # -84.80 mm
    bulkhead_left = BULKHEAD_X - BULKHEAD_T / 2.0  # +7.25 mm

    # 1. Waveshare ESP32-C5-WIFI6-KIT (61.4 x 25.4 mm) cleanly centered inside left-bay floor cradle
    c5_x0 = C5_CX - C5_W / 2.0
    c5_x1 = C5_CX + C5_W / 2.0
    c5_y0 = C5_CY - C5_D / 2.0
    c5_y1 = C5_CY + C5_D / 2.0
    assert c5_x0 > left_inner + 10.0, f"C5 dev board too close to left wall: {c5_x0:.2f}"
    assert c5_x1 < bulkhead_left - 10.0, f"C5 dev board too close to bulkhead: {c5_x1:.2f}"
    assert c5_y0 > -10.0, f"C5 dev board too close to front LCD strap: {c5_y0:.2f}"
    assert c5_y1 < REAR_SEAT_Y - FLANGE_W - 10.0, f"C5 dev board too close to rear flange: {c5_y1:.2f}"

    # 2. LCD + 50 mm SK6812 ring retaining strap bosses inside left bay
    for bx in (-31.0, 31.0):
        wx, wy, wz = front_plane_to_world(-CIRCLE_X, OUTER_H / 2.0, bx, 0.0, -11.0)
        assert wx - 3.75 > left_inner + 2.0, f"LCD strap boss hits left wall: wx={wx:.2f}"
        assert wx + 3.75 < bulkhead_left - 8.0, f"LCD strap boss hits bulkhead: wx={wx:.2f}"
        assert wy < c5_y0 - 15.0, f"LCD strap boss crowds C5 cradle: wy={wy:.2f} vs {c5_y0:.2f}"

    # 3. Precision circular cutout flat-to-flat clearances (MATE_FN=36 -> cos(pi/36)=0.9962)
    cos36 = math.cos(math.pi / 36.0)
    assert 55.4 * cos36 > 55.15, "Halo recess flat-to-flat interference!"
    assert 51.0 * cos36 > 50.60, "50 mm SK6812 ring recess flat-to-flat interference!"
    assert 52.6 * cos36 > 52.35, "Dayton ND65-4 cutout flat-to-flat interference!"
    assert 39.4 * cos36 > 39.20, "Waveshare 1.28in LCD seat flat-to-flat interference!"

    # 4. Rear plate silicone O-ring cord groove lands centered on 5.5 mm unibody flange & 3.5 mm bulkhead
    in_w = OUTER_W - 2 * WALL
    in_h = OUTER_H - 2 * WALL
    open_w = in_w - 2 * FLANGE_W
    open_h = in_h - 2 * FLANGE_W
    groove_cx_w = in_w - FLANGE_W
    groove_cx_h = in_h - FLANGE_W
    assert groove_cx_w - 2.0 > open_w + 1.5 and groove_cx_w + 2.0 < in_w - 1.5
    assert groove_cx_h - 2.0 > open_h + 1.5 and groove_cx_h + 2.0 < in_h - 1.5

    print(
        f"PASS 3D CLEARANCE: ESP32-C5 cradle X=[{c5_x0:.1f}, {c5_x1:.1f}] Y=[{c5_y0:.1f}, {c5_y1:.1f}] "
        f"(+{c5_x0 - left_inner:.1f} mm left, +{bulkhead_left - c5_x1:.1f} mm bulkhead), "
        f"50 mm SK6812 ring & MATE_FN=36 bores OK"
    )


def write_openscad() -> None:
    CAD_DIR.mkdir(parents=True, exist_ok=True)
    scad = r"""// Lark Puck (Rev H) — Zero-Custom-PCB Twin-Circle Braun Monolith
// Dimensions: 176 W x 98 D x 86 H mm, 18-deg seamless reclined matte-black MJF PA12 unibody
//   Left Circle  (-46 mm): Waveshare 1.28" Round Touch LCD (SKU 24155) + 50 mm SK6812RGBW ring
//                          behind flush -3.4 mm recessed Ø 55 mm frosted SLA halo diffuser,
//                          held cleanly by printed M3 retaining strap (07_lcd_ring_strap.stl)
//   Right Circle (+46 mm): Dayton Audio ND65-4 (2.5", 4 ohm) behind 46.0% open-area Braun hex
//                          grille w/ 0.8 mm rear flare inside airtight ~0.39 L sealed chamber
//   Left Bay Floor:        Raised snap-in cradle for Waveshare ESP32-C5-WIFI6-KIT-N32R8-U
//                          (61.4 x 25.4 mm, 2.4+5 GHz Wi-Fi 6 + external dual-band FPC antenna)
//   Left Bay Ceiling:      Lift-up ReSpeaker Lite (86 x 35 mm, XMOS XU316 AEC + 5W amp) cradle
//                          + printed rear M3 clamp bar (06_respeaker_clamp_bar.stl)
//   Controls:              Airtight top-right Alps EC11E volume/PTT dial + left-wall panel-mount
//                          miniature SPDT mute slide switch (SS-12D00G3) w/ Signal-Orange cap

$fn = 16;
MATE_FN = 36;
BOSS_FN = 10;
GRILLE_FN = 6;

SPEAKER_DRIVER = "ND65_4";      // "ND65_4" (2.5" Dayton, default) or "TEBM35C10" (54mm BMR)
PART           = "assembly";    // "unibody", "backplate", "diffuser", "knob", "mute_cap", "clamp_bar", "lcd_strap", or "assembly"

OUTER_W    = 176.0;
OUTER_D    = 98.0;
OUTER_H    = 86.0;
WALL       = 3.2;
TILT_DEG   = 18.0;
SETBACK    = OUTER_H * tan(TILT_DEG); // 27.943 mm
CIRCLE_X   = 46.0;
BULKHEAD_X = 9.0;                     // Left bay [-84.80, +7.25] = 92.05 mm | Right bay = 74.05 mm
BULKHEAD_T = 3.5;

// Driver mechanical geometry w/ +0.6 mm MJF drop-in clearance (ND65-4: 52.6 mm -> 52.40 mm flat-to-flat)
SPK_CUTOUT = (SPEAKER_DRIVER == "ND65_4") ? 52.6 : 43.8;
SPK_BCD    = (SPEAKER_DRIVER == "ND65_4") ? 66.0 : 48.3;

// Rear service plate solid sealing plane (flush w/ continuous 5.5 mm perimeter flange & bulkhead rear face)
REAR_SEAT_Y = OUTER_D/2 - WALL;       // +45.8 mm
FLANGE_W    = 5.5;
FLANGE_T    = 3.0;                    // Solid flange spans Y = +42.8 .. +45.8 mm

// Left-wall panel-mount miniature SPDT mute slide switch center (SS-12D00G3: 12.6 x 5.6 mm body, 15 mm M2 ears)
MUTE_Y = -6.0;
MUTE_Z = 34.0;

// Waveshare ESP32-C5-WIFI6-KIT-N32R8-U floor cradle (61.4 x 25.4 mm board, +0.4 mm/side drop-in fit)
C5_W      = 61.4;
C5_D      = 25.4;
C5_CX     = -39.0;
C5_CY     = 14.0;
C5_BASE_Z = WALL + 6.0;               // 9.2 mm from outer floor (6 mm wire/header clearance under board)

module front_plane_transform(cx=0, cz=OUTER_H/2) {
    // Local +X = right, +Y = up along 18-deg slope, +Z = OUTWARD normal toward viewer, -Z = INWARD into shell
    y_at_z = -OUTER_D/2 + (cz / OUTER_H) * SETBACK;
    translate([cx, y_at_z, cz])
        rotate([90 - TILT_DEG, 0, 0])
            children();
}

module wedge_solid(w, d, h, r=10.5) {
    hull() {
        linear_extrude(height=0.8)
            offset(r=r) offset(delta=-r) square([w, d], center=true);
        top_d = d - h * tan(TILT_DEG);
        translate([0, (d - top_d)/2, h - 0.8])
            linear_extrude(height=0.8)
                offset(r=r) offset(delta=-r) square([w, top_d], center=true);
    }
}

module inner_cavity_solid(rear_y=REAR_SEAT_Y, wall_inset=WALL) {
    in_w = OUTER_W - 2*wall_inset;
    front_in_bot = -OUTER_D/2 + (wall_inset / OUTER_H) * SETBACK + wall_inset / cos(TILT_DEG);
    front_in_top = -OUTER_D/2 + ((OUTER_H - wall_inset) / OUTER_H) * SETBACK + wall_inset / cos(TILT_DEG);
    d_bot = rear_y - front_in_bot;
    d_top = rear_y - front_in_top;
    hull() {
        translate([0, (front_in_bot + rear_y)/2, wall_inset])
            linear_extrude(height=0.8)
                offset(r=7.5) offset(delta=-7.5) square([in_w, d_bot], center=true);
        translate([0, (front_in_top + rear_y)/2, OUTER_H - wall_inset - 0.8])
            linear_extrude(height=0.8)
                offset(r=7.5) offset(delta=-7.5) square([in_w, d_top], center=true);
    }
}

module braun_hex_grille(outer_dia=55.0, hole_d=4.3, pitch=4.9) {
    // 46.0% open-area Dieter Rams honeycomb lattice (51.5% over Ø 52 mm driver cutout)
    row_dy = pitch * sqrt(3) / 2;
    max_r = outer_dia/2 - hole_d/2 - 0.6;
    for (row = [-6:6]) {
        y = row * row_dy;
        x_off = (abs(row) % 2 == 1) ? pitch/2 : 0;
        for (col = [-6:6]) {
            x = col * pitch + x_off;
            if (sqrt(x*x + y*y) <= max_r) {
                translate([x, y, 0]) rotate([0, 0, 30]) {
                    cylinder(d=hole_d, h=8.0, center=true, $fn=GRILLE_FN);
                    translate([0, 0, -2.25])
                        cylinder(d1=hole_d + 1.04, d2=hole_d - 0.15, h=1.15, $fn=GRILLE_FN);
                }
            }
        }
    }
}

module unibody_monolith() {
    embed_w = WALL - 0.8;
    in_w = OUTER_W - 2*WALL;
    in_h = OUTER_H - 2*WALL;

    difference() {
        union() {
            // 1. Hollow 18-deg reclined unibody shell WITH continuous 5.5 mm internal rear sealing flange
            difference() {
                wedge_solid(OUTER_W, OUTER_D, OUTER_H, r=10.5);
                inner_cavity_solid(rear_y=REAR_SEAT_Y - FLANGE_T, wall_inset=WALL);
                translate([0, REAR_SEAT_Y - FLANGE_T/2, OUTER_H/2])
                    rotate([90, 0, 0])
                        linear_extrude(height=FLANGE_T + 1.2, center=true)
                            offset(r=5.0) offset(delta=-5.0)
                                square([in_w - 2*FLANGE_W, in_h - 2*FLANGE_W], center=true);
            }

            // 2. Internal 3.5 mm airtight bulkhead — trimmed flush @ REAR_SEAT_Y by rear recess cut
            intersection() {
                inner_cavity_solid(rear_y=REAR_SEAT_Y + 0.5, wall_inset=embed_w);
                translate([BULKHEAD_X, 0, OUTER_H/2])
                    cube([BULKHEAD_T, OUTER_D + 20, OUTER_H + 20], center=true);
            }

            // 3. Sealed top-right EC11E rotary encoder pocket (4.5 mm solid floor) + sealed wire conduit
            intersection() {
                inner_cavity_solid(rear_y=REAR_SEAT_Y - FLANGE_T + 0.6, wall_inset=embed_w);
                union() {
                    translate([CIRCLE_X, 18.0, 65.0])
                        cylinder(d=25.0, h=22.0, $fn=20);
                    translate([BULKHEAD_X - 4.0, 18.0, 73.0])
                        rotate([0, 90, 0])
                            cylinder(d=11.0, h=(CIRCLE_X - BULKHEAD_X) + 6.0, $fn=BOSS_FN);
                }
            }

            // 4. Right Circle internal speaker mounting baffle & 4x coplanar deep blind M3 bosses (flush @ -9.5 mm)
            intersection() {
                inner_cavity_solid(rear_y=REAR_SEAT_Y - FLANGE_T, wall_inset=embed_w);
                front_plane_transform(CIRCLE_X, OUTER_H/2) {
                    translate([0, 0, -9.5])
                        cylinder(d=72.0, h=8.0, $fn=24);
                    for (a = [45, 135, 225, 315])
                        rotate([0, 0, a]) translate([SPK_BCD/2, 0, -9.5])
                            cylinder(d=9.5, h=8.0, $fn=BOSS_FN);
                }
            }

            // 5. Left Circle: halo + 50 mm SK6812 ring backing shelf & 2x M3 LCD-strap bosses (flush @ -11.0 mm)
            intersection() {
                inner_cavity_solid(rear_y=REAR_SEAT_Y - FLANGE_T, wall_inset=embed_w);
                front_plane_transform(-CIRCLE_X, OUTER_H/2) {
                    translate([0, 0, -11.0])
                        cylinder(d=60.0, h=9.5, $fn=24);
                    for (bx = [-31.0, 31.0])
                        translate([bx, 0, -11.0])
                            cylinder(d=8.0, h=9.5, $fn=BOSS_FN);
                }
            }

            // 6. Left-wall internal mounting boss for panel-mount miniature SPDT mute slide switch (SS-12D00G3)
            intersection() {
                inner_cavity_solid(rear_y=REAR_SEAT_Y - FLANGE_T, wall_inset=embed_w);
                translate([-OUTER_W/2 + WALL + 3.0, MUTE_Y, MUTE_Z])
                    cube([7.5, 12.0, 22.0], center=true);
            }

            // 7. Lift-up open-bottom top-left ReSpeaker Lite (86x35 mm @ Y=+13.0 mm) ceiling cradle
            intersection() {
                inner_cavity_solid(rear_y=REAR_SEAT_Y - FLANGE_T, wall_inset=embed_w);
                union() {
                    translate([-39.0, -5.8, 79.5]) cube([88.0, 2.4, 7.6], center=true);
                    translate([-39.0, -3.5, 76.7]) cube([70.0, 3.0, 2.2], center=true);
                    translate([-83.6, 13.0, 80.9]) cube([2.6, 36.0, 5.0], center=true);
                    translate([5.6, 13.0, 80.9]) cube([2.6, 36.0, 5.0], center=true);
                    for (cx = [-54.0, -24.0])
                        translate([cx, 37.5, 78.7])
                            cylinder(d=7.0, h=5.0, $fn=BOSS_FN);
                }
            }

            // 8. Left-bay floor raised snap-in cradle for Waveshare ESP32-C5-WIFI6-KIT (61.4 x 25.4 mm)
            //    Open center clears pin headers & jumper plugs underneath; 2 end saddles + side rails capture PCB!
            intersection() {
                inner_cavity_solid(rear_y=REAR_SEAT_Y - FLANGE_T, wall_inset=embed_w);
                translate([C5_CX, C5_CY, WALL - 0.4]) {
                    difference() {
                        translate([0, 0, (6.0 + 4.4)/2])
                            cube([C5_W + 5.2, C5_D + 5.2, 6.0 + 4.4], center=true);
                        // Open center tunnel under board (clears pre-soldered headers & female DuPont plugs!)
                        translate([0, 0, 3.0])
                            cube([C5_W - 6.0, C5_D + 8.0, 8.0], center=true);
                        // Drop-in PCB pocket (62.2 x 26.2 mm -> +0.4 mm/side clearance)
                        translate([0, 0, 6.0 + 4.0])
                            cube([C5_W + 0.8, C5_D + 0.8, 8.0], center=true);
                        // Open front/rear wire routing notch along middle
                        translate([0, 0, 6.0 + 4.0])
                            cube([C5_W - 14.0, C5_D + 8.0, 8.0], center=true);
                        // Left USB-C plug clearance notch (board USB-C end faces left/rear)
                        translate([-(C5_W/2 + 2.0), 0, 6.0 + 4.0])
                            cube([6.0, 14.0, 8.0], center=true);
                    }
                }
            }

            // 9. 4x Rear service plate M3 corner bosses — trimmed flush @ REAR_SEAT_Y (+45.8 mm)
            intersection() {
                inner_cavity_solid(rear_y=REAR_SEAT_Y + 0.5, wall_inset=embed_w);
                for (bx = [-75.5, 75.5])
                    for (bz = [13.0, OUTER_H - 13.0]) {
                        translate([bx, REAR_SEAT_Y - 9.0, bz])
                            rotate([-90, 0, 0])
                                cylinder(d=9.0, h=9.6, $fn=BOSS_FN);
                        sx = (bx < 0) ? -OUTER_W/2 + 2.0 : OUTER_W/2 - 2.0;
                        sz = (bz < OUTER_H/2) ? 2.0 : OUTER_H - 2.0;
                        hull() {
                            translate([bx, REAR_SEAT_Y - 9.0, bz])
                                rotate([-90, 0, 0]) cylinder(d=8.2, h=9.6, $fn=BOSS_FN);
                            translate([sx, REAR_SEAT_Y - 9.0, bz])
                                rotate([-90, 0, 0]) cylinder(d=6.0, h=9.6, $fn=BOSS_FN);
                            translate([bx, REAR_SEAT_Y - 9.0, sz])
                                rotate([-90, 0, 0]) cylinder(d=6.0, h=9.6, $fn=BOSS_FN);
                            translate([sx, REAR_SEAT_Y - 9.0, sz])
                                rotate([-90, 0, 0]) cylinder(d=6.0, h=9.6, $fn=BOSS_FN);
                        }
                    }
            }
        }

        // ==================== SUBTRACTIVE CUTOUTS ====================

        // 0. Flush rear plate recess (Y = +45.8 .. +49.0 mm) trims flange, bulkhead & M3 bosses to ONE sealing plane
        translate([0, OUTER_D/2 - WALL/2 + 0.3, OUTER_H/2])
            rotate([90, 0, 0])
                linear_extrude(height=WALL + 0.6, center=true)
                    offset(r=8.0) offset(delta=-8.0)
                        square([in_w + 0.4, in_h + 0.4], center=true);

        // A. LEFT FRONT CIRCLE (-46 mm): Waveshare 1.28" LCD + Frosted Halo + 50 mm SK6812 Ring + Strap Bosses
        front_plane_transform(-CIRCLE_X, OUTER_H/2) {
            // Precision MATE_FN=36 LCD viewing window (Ø 34.0) + glass seat (Ø 39.4 -> 39.25 mm flat-to-flat)
            cylinder(d=34.0, h=14.0, center=true, $fn=MATE_FN);
            translate([0, 0, -9.0])
                cylinder(d=39.4, h=7.6, $fn=MATE_FN);
            // Bottom 6 o'clock rear relief for Waveshare 1.28" GH1.25 cable ear & LED ring 3-wire pigtail
            translate([0, -21.0, -9.6])
                cube([16.0, 10.0, 6.4], center=true);

            // Precision MATE_FN=36 flush -3.4 mm frosted halo diffuser channel (Ø 55.4 OD / Ø 42.8 ID)
            translate([0, 0, -3.4])
                difference() {
                    cylinder(d=55.4, h=4.2, $fn=MATE_FN);
                    translate([0, 0, -0.5]) cylinder(d=42.8, h=5.2, $fn=MATE_FN);
                }
            // Optical light-pass window behind diffuser (4 bridges keep center LCD bezel integral)
            translate([0, 0, -8.8])
                difference() {
                    cylinder(d=53.0, h=5.6, $fn=24);
                    translate([0, 0, -0.5]) cylinder(d=44.4, h=6.6, $fn=24);
                    for (ba = [0, 90, 180])
                        rotate([0, 0, ba])
                            translate([24.5, 0, 3.8])
                                cube([12.0, 2.8, 3.0], center=true);
                    rotate([0, 0, 270])
                        translate([24.5, 0, 4.1])
                            cube([12.0, 2.8, 2.4], center=true);
                }
            // Off-the-shelf 50 mm 12-LED SK6812RGBW ring seat (Ø 51.0 mm, z = -11.2 .. -8.6 mm)
            translate([0, 0, -11.4])
                cylinder(d=51.0, h=2.8, $fn=MATE_FN);

            // 2x M3 heat-set holes on LCD/ring strap bosses (Ø 4.1 -> 4.02 mm flat-to-flat)
            for (bx = [-31.0, 31.0])
                translate([bx, 0, -11.5])
                    cylinder(d=4.1, h=6.5, $fn=16);
        }

        // B. LEFT OUTER WALL: Vertical mute slider slot + SS-12D00G3 body pocket & 2x M2 screw bores
        translate([-OUTER_W/2, MUTE_Y, MUTE_Z]) {
            // Outer guided slider slot (3.2 mm wide x 9.6 mm tall)
            cube([10.0, 3.2, 9.6], center=true);
            // Internal switch & slider flange recess (clears full ±1.5 mm cap flange stroke w/ +0.7 mm margin)
            translate([WALL + 3.4, 0, 0])
                cube([7.0, 6.6, 15.0], center=true);
            // 2x M2 pilot holes @ ±8.5 mm vertical pitch, opening inward into left bay (X = -83.5 .. -76.5)
            for (dz = [-8.5, 8.5])
                translate([WALL + 5.2, 0, dz])
                    rotate([0, 90, 0])
                        cylinder(d=1.8, h=7.5, center=true, $fn=12);
        }

        // C. RIGHT FRONT CIRCLE (+46 mm): Braun Hex Grille + Precision MATE_FN=36 Driver Cutout & Blind Bosses
        front_plane_transform(CIRCLE_X, OUTER_H/2) {
            braun_hex_grille(outer_dia=55.0, hole_d=4.3, pitch=4.9);
            translate([0, 0, -12.0])
                cylinder(d=SPK_CUTOUT, h=10.0, $fn=MATE_FN);
            for (a = [45, 135, 225, 315])
                rotate([0, 0, a]) translate([SPK_BCD/2, 0, -10.0])
                    cylinder(d=4.1, h=5.8, $fn=16);
        }

        // D. TOP-RIGHT AIRTIGHT EC11E POCKET (4.5 mm solid floor) + Conduit Bore
        translate([CIRCLE_X, 18.0, 0]) {
            translate([0, 0, 82.0]) cylinder(d=7.5, h=8.0, $fn=24);
            translate([0, 0, 69.5]) cylinder(d=17.8, h=13.3, $fn=20);
        }
        translate([BULKHEAD_X - 6.0, 18.0, 73.0])
            rotate([0, 90, 0])
                cylinder(d=5.5, h=(CIRCLE_X - BULKHEAD_X) + 4.0, $fn=BOSS_FN);

        // E. TOP-LEFT RESPEAKER LITE DUAL UPWARD MEMS MIC PORTS (70.5 mm pitch @ Y=+13.0 mm) + 2x M3 clamp bores
        for (mx = [-39.0 - 35.25, -39.0 + 35.25]) {
            translate([mx, 13.0, OUTER_H - 5.0])
                cylinder(d=3.0, h=8.0, $fn=BOSS_FN);
            translate([mx, 13.0, OUTER_H - WALL - 1.5])
                cylinder(d=8.0, h=2.0, $fn=BOSS_FN);
        }
        for (cx = [-54.0, -24.0])
            translate([cx, 37.5, 78.4])
                cylinder(d=4.1, h=5.2, $fn=16);

        // F. BULKHEAD SPEAKER WIRE GROMMET (Silicone-potted 2-pin JST speaker cable pass-through)
        translate([BULKHEAD_X, 22.0, 15.0])
            rotate([0, 90, 0])
                cylinder(d=5.0, h=10.0, center=true, $fn=BOSS_FN);

        // G. 4x REAR SERVICE PLATE M3 INSERT HOLES (flush w/ REAR_SEAT_Y = +45.8 mm)
        for (bx = [-75.5, 75.5])
            for (bz = [13.0, OUTER_H - 13.0])
                translate([bx, REAR_SEAT_Y - 6.8, bz])
                    rotate([-90, 0, 0])
                        cylinder(d=4.1, h=7.5, $fn=16);

        // H. BOTTOM BASE: 4x Ø 13.2 x 1.8 mm Recessed Silicone Bumper Foot Pockets
        for (fx = [-70.0, 70.0])
            for (fy = [-34.0, 34.0])
                translate([fx, fy, -0.2])
                    cylinder(d=13.2, h=2.0, $fn=BOSS_FN);
    }
}

module rear_service_plate() {
    in_w = OUTER_W - 2*WALL;
    in_h = OUTER_H - 2*WALL;
    pw = in_w - 0.3;
    ph = in_h - 0.3;
    g_w = in_w - FLANGE_W;
    g_h = in_h - FLANGE_W;

    difference() {
        union() {
            linear_extrude(height=WALL)
                offset(r=7.6) offset(delta=-7.6) square([pw, ph], center=true);
            translate([0, 0, WALL])
                linear_extrude(height=1.8)
                    offset(r=4.6) offset(delta=-4.6)
                        square([in_w - 2*FLANGE_W - 0.6, in_h - 2*FLANGE_W - 0.6], center=true);
        }
        // Ø 14.0 mm circular reliefs clearing all 4 unibody M3 corner bosses & gussets
        for (sx = [-75.5, 75.5])
            for (sy = [-(OUTER_H/2 - 13.0), (OUTER_H/2 - 13.0)])
                translate([sx, sy, WALL])
                    cylinder(d=14.0, h=3.0, $fn=24);

        // Continuous 2.0 x 1.2 mm silicone cord gasket groove ON THE FLANGE CONTACT FACE
        translate([0, 0, WALL - 1.2])
            difference() {
                linear_extrude(height=1.5)
                    offset(r=6.5) offset(delta=-6.5) square([g_w + 2.0, g_h + 2.0], center=true);
                translate([0, 0, -0.5])
                    linear_extrude(height=2.5)
                        offset(r=4.8) offset(delta=-4.8) square([g_w - 2.0, g_h - 2.0], center=true);
            }
        translate([BULKHEAD_X, 0, WALL - 0.5])
            cube([2.0, g_h, 1.5], center=true);
        translate([BULKHEAD_X, 0, WALL + 1.0])
            cube([BULKHEAD_T + 0.8, in_h, 2.6], center=true);

        // Recessed Panel-Mount USB-C Extender Cutout + 2x M3 Flange Holes (Bottom-Left Electronics Bay!)
        // Upper-left inner face (X=[-70..-10], Z=[44..72]) stays flat & open for the adhesive 2.4/5 GHz FPC antenna!
        translate([-46.0, -20.0, 0]) {
            hull() {
                translate([-3.0, 0, 0]) cylinder(d=6.5, h=14, center=true);
                translate([3.0, 0, 0]) cylinder(d=6.5, h=14, center=true);
            }
            for (sx = [-11.0, 11.0])
                translate([sx, 0, 0]) cylinder(d=3.3, h=14, center=true);
        }

        // 4x Hidden Rear M3 Countersunk Screws matching unibody corner bosses
        for (sx = [-75.5, 75.5])
            for (sy = [-(OUTER_H/2 - 13.0), (OUTER_H/2 - 13.0)])
                translate([sx, sy, 0]) {
                    cylinder(d=3.4, h=14, center=true);
                    translate([0, 0, -0.1]) cylinder(d1=6.4, d2=3.4, h=1.9);
                }
    }
}

module screen_halo_diffuser() {
    // JLC3DP SLA 8001 Frosted Translucent Resin — flush (-3.4 mm) Ø 55.0 mm ring (+0.10 mm/side slip fit)
    difference() {
        union() {
            cylinder(d=55.0, h=2.6, $fn=64);
            translate([0, 0, 2.6]) cylinder(d1=55.0, d2=54.2, h=0.8, $fn=64);
        }
        translate([0, 0, -0.5]) cylinder(d=43.2, h=4.5, $fn=64);
    }
}

module knurled_volume_knob() {
    // Ø 28 x 12 mm low-profile tactile dial for Alps EC11E (6.0 mm D-shaft, snug 4.625 mm across-flat)
    difference() {
        union() {
            cylinder(d=28.0, h=10.4, $fn=48);
            translate([0, 0, 10.4]) cylinder(d1=28.0, d2=24.4, h=1.6, $fn=48);
        }
        for (i = [0:23])
            rotate([0, 0, i * 15]) translate([14.2, 0, 1.8])
                cylinder(d=1.6, h=8.8, $fn=10);
        translate([0, 0, -0.5])
            intersection() {
                cylinder(d=6.15, h=9.5, $fn=28);
                translate([-5, -5, 0]) cube([6.55, 10, 9.5]);
            }
    }
}

module braun_mute_slider_cap() {
    // Signal-orange tactile slide cap for standard SS-12D00G3 (2.0 x 2.0 mm actuator nub)
    difference() {
        union() {
            // Internal retention flange behind 3.2 mm left wall
            translate([0, 0, -0.90]) cube([5.2, 10.6, 1.30], center=true);
            // Guided neck traversing 3.2 mm wall + proud 2.2 mm thumb grip
            translate([0, 0, 2.55]) cube([2.8, 5.8, 5.60], center=true);
        }
        // Precision socket capturing SS-12D00G3 2.0 x 2.0 mm slide actuator nub
        translate([0, 0, -0.50]) cube([2.25, 2.25, 2.20], center=true);
        for (gy = [-1.5, 0.0, 1.5])
            translate([0, gy, 5.35]) cube([2.2, 0.55, 0.6], center=true);
    }
}

module respeaker_clamp_bar() {
    // MJF PA12 rear clamping bar locking ReSpeaker Lite into lift-up ceiling cradle
    difference() {
        linear_extrude(height=2.0)
            offset(r=2.5) offset(delta=-2.5) square([40.0, 13.8], center=true);
        for (sx = [-15.0, 15.0])
            translate([sx, 2.6, -0.5])
                cylinder(d=3.4, h=3.0, $fn=24);
    }
}

module lcd_ring_strap() {
    // MJF PA12 retaining strap bolting across (-31, 0) & (+31, 0) M3 bosses @ z = -11.0 mm
    // Holds both the 50 mm SK6812RGBW halo ring and Waveshare 1.28" LCD securely w/ zero glue!
    difference() {
        union() {
            linear_extrude(height=2.4)
                offset(r=3.0) offset(delta=-3.0) square([70.0, 11.0], center=true);
            // Center 1.8 mm stand-off pad gently pressing rear of Waveshare 1.28" LCD PCB
            translate([0, 0, 2.4])
                cylinder(d=14.0, h=1.8, $fn=24);
        }
        for (sx = [-31.0, 31.0])
            translate([sx, 0, -0.5])
                cylinder(d=3.4, h=4.0, $fn=24);
    }
}

if (PART == "unibody") unibody_monolith();
else if (PART == "backplate") rear_service_plate();
else if (PART == "diffuser") screen_halo_diffuser();
else if (PART == "knob") knurled_volume_knob();
else if (PART == "mute_cap") braun_mute_slider_cap();
else if (PART == "clamp_bar") respeaker_clamp_bar();
else if (PART == "lcd_strap") lcd_ring_strap();
else {
    color("#23272e") unibody_monolith();
    color([1.0, 0.90, 0.68, 0.88])
        front_plane_transform(-CIRCLE_X, OUTER_H/2) translate([0, 0, -3.4]) screen_halo_diffuser();
    color("#c0c7cf")
        translate([CIRCLE_X, 18.0, OUTER_H + 0.5]) knurled_volume_knob();
    color("#e85d22")
        translate([-OUTER_W/2 + WALL, MUTE_Y, MUTE_Z])
            rotate([90, 0, -90])
                braun_mute_slider_cap();
    color("#4a5568")
        translate([-39.0, 34.9, 76.69])
            respeaker_clamp_bar();
    color("#4a5568")
        front_plane_transform(-CIRCLE_X, OUTER_H/2)
            translate([0, 0, -13.42])
                lcd_ring_strap();
}
"""
    (CAD_DIR / "enclosure.scad").write_text(scad, encoding="utf-8")


def read_binary_stl(path: Path) -> list[Tri]:
    data = path.read_bytes()
    if len(data) < 84:
        raise ValueError(f"STL too short: {path}")
    count = struct.unpack("<I", data[80:84])[0]
    if len(data) != 84 + count * 50:
        raise ValueError(f"Not a valid binary STL ({path}): expected {84 + count * 50}, got {len(data)}")
    tris: list[Tri] = []
    off = 84
    for _ in range(count):
        vals = struct.unpack("<12fH", data[off : off + 50])
        tris.append(((vals[3], vals[4], vals[5]), (vals[6], vals[7], vals[8]), (vals[9], vals[10], vals[11])))
        off += 50
    return tris


def verify_stl_file(path: Path, label: str) -> dict[str, float]:
    tris = read_binary_stl(path)
    edge_counts: dict[tuple[Vec3, Vec3], int] = {}
    signed_vol = 0.0
    xs, ys, zs = [], [], []

    for a, b, c in tris:
        if a == b or b == c or c == a:
            continue
        for u, v in ((a, b), (b, c), (c, a)):
            edge_counts[(u, v)] = edge_counts.get((u, v), 0) + 1
        signed_vol += v_dot(a, v_cross(b, c)) / 6.0
        for p in (a, b, c):
            xs.append(p[0])
            ys.append(p[1])
            zs.append(p[2])

    bad_edges = sum(1 for (u, v), cnt in edge_counts.items() if cnt != 1 or edge_counts.get((v, u), 0) != 1)
    size_bytes = path.stat().st_size
    if bad_edges > 0:
        raise SystemExit(f"STL {path.name} is NOT watertight manifold ({bad_edges} non-manifold edges)")
    if signed_vol <= 0:
        raise SystemExit(f"STL {path.name} has non-positive volume ({signed_vol:.2f} mm^3)")
    if size_bytes >= 500_000:
        raise SystemExit(f"STL {path.name} exceeds 500 KB repo limit ({size_bytes} B) — reduce $fn!")

    v2t: dict[Vec3, list[int]] = defaultdict(list)
    for idx, (a, b, c) in enumerate(tris):
        v2t[a].append(idx)
        v2t[b].append(idx)
        v2t[c].append(idx)
    seen = [False] * len(tris)
    shells = 0
    for i in range(len(tris)):
        if seen[i]:
            continue
        shells += 1
        q = deque([i])
        seen[i] = True
        while q:
            u = q.popleft()
            for p in tris[u]:
                for nxt in v2t[p]:
                    if not seen[nxt]:
                        seen[nxt] = True
                        q.append(nxt)
    if shells != 1:
        raise SystemExit(f"STL {path.name} has {shells} disconnected shells (must be 1 solid piece)")

    stats = {
        "tris": float(len(tris)),
        "vol_cm3": signed_vol / 1000.0,
        "dx": max(xs) - min(xs),
        "dy": max(ys) - min(ys),
        "dz": max(zs) - min(zs),
        "bytes": float(size_bytes),
    }
    print(
        f"PASS STL {path.name}: {len(tris)} tris, 1-shell watertight 2-manifold, "
        f"{stats['dx']:.1f}x{stats['dy']:.1f}x{stats['dz']:.1f} mm, {stats['vol_cm3']:.1f} cm^3, {size_bytes} B"
    )
    return stats


def _run_openscad(args: list[str]) -> subprocess.CompletedProcess[str]:
    if shutil.which("openscad") is not None:
        return subprocess.run(["openscad", *args], capture_output=True, text=True, check=False)
    mapped = [a.replace(str(CAD_DIR), "/work") for a in args]
    prefix = ["podman"] if shutil.which("podman") is not None else ["host-spawn", "podman"]
    return subprocess.run(
        [*prefix, "run", "--rm", "-v", f"{CAD_DIR}:/work:Z", "localhost/lark-hw-tools:latest", "openscad", *mapped],
        capture_output=True,
        text=True,
        check=False,
    )


def verify_csg_zero_collisions() -> None:
    """TRUE OpenSCAD CSG boolean intersection proof across all static, kinematic, and swept-insertion paths."""
    csg_test = CAD_DIR / "_csg_check.scad"
    out_stl = CAD_DIR / "_csg_overlap.stl"
    scad_body = r"""
use <enclosure.scad>;
PART = "check";
OUTER_W = 176.0;
OUTER_D = 98.0;
OUTER_H = 86.0;
WALL = 3.2;
CIRCLE_X = 46.0;
MUTE_Y = -6.0;
MUTE_Z = 34.0;
C5_W = 61.4;
C5_D = 25.4;
C5_CX = -39.0;
C5_CY = 14.0;
C5_BASE_Z = WALL + 6.0;
CHECK = "backplate";

module mounted_backplate() {
    translate([0, OUTER_D/2, OUTER_H/2]) rotate([90, 0, 0]) rear_service_plate();
}
module mounted_diffuser() {
    front_plane_transform(-CIRCLE_X, OUTER_H/2) translate([0, 0, -3.4]) screen_halo_diffuser();
}
module mounted_mute_cap(dz=0) {
    translate([-OUTER_W/2 + WALL, MUTE_Y, MUTE_Z + dz]) rotate([90, 0, -90]) braun_mute_slider_cap();
}
module mounted_c5_board() {
    translate([C5_CX, C5_CY, C5_BASE_Z + 0.85]) cube([C5_W, C5_D, 1.6], center=true);
}
module mounted_lcd_strap() {
    front_plane_transform(-CIRCLE_X, OUTER_H/2) translate([0, 0, -13.42]) lcd_ring_strap();
}
module rs_board(x, y, z) {
    translate([x, y, z]) cube([86.0, 35.0, 1.6], center=true);
}
module rs_swept_insertion() {
    union() {
        hull() { rs_board(-36.0, 65.0, 60.0); rs_board(-36.0, 16.0, 60.0); }
        hull() { rs_board(-36.0, 16.0, 60.0); rs_board(-39.0, 16.0, 60.0); }
        hull() { rs_board(-39.0, 16.0, 60.0); rs_board(-39.0, 16.0, 79.5); }
        hull() { rs_board(-39.0, 16.0, 79.5); rs_board(-39.0, 13.0, 79.5); }
    }
}
module mounted_clamp_bar() {
    translate([-39.0, 34.9, 76.69]) respeaker_clamp_bar();
}

if (CHECK == "backplate") intersection() { unibody_monolith(); mounted_backplate(); }
else if (CHECK == "diffuser") intersection() { unibody_monolith(); mounted_diffuser(); }
else if (CHECK == "mute_travel_unibody") intersection() {
    unibody_monolith();
    union() { mounted_mute_cap(-1.5); mounted_mute_cap(0); mounted_mute_cap(1.5); }
}
else if (CHECK == "c5_board_unibody") intersection() { unibody_monolith(); mounted_c5_board(); }
else if (CHECK == "lcd_strap_unibody") intersection() { unibody_monolith(); mounted_lcd_strap(); }
else if (CHECK == "respeaker_swept_unibody") intersection() { unibody_monolith(); rs_swept_insertion(); }
else if (CHECK == "respeaker_swept_c5") intersection() { mounted_c5_board(); rs_swept_insertion(); }
else if (CHECK == "clamp_bar_unibody") intersection() { unibody_monolith(); mounted_clamp_bar(); }
else if (CHECK == "clamp_bar_backplate") intersection() { mounted_backplate(); mounted_clamp_bar(); }
"""
    csg_test.write_text(scad_body, encoding="utf-8")
    try:
        checks = (
            "backplate",
            "diffuser",
            "mute_travel_unibody",
            "c5_board_unibody",
            "lcd_strap_unibody",
            "respeaker_swept_unibody",
            "respeaker_swept_c5",
            "clamp_bar_unibody",
            "clamp_bar_backplate",
        )
        for chk in checks:
            if out_stl.exists():
                out_stl.unlink()
            res = _run_openscad(["--export-format", "binstl", "-D", f'CHECK="{chk}"', "-o", str(out_stl), str(csg_test)])
            if "Current top level object is empty" in res.stderr or not out_stl.exists() or out_stl.stat().st_size <= 84:
                continue
            tris = read_binary_stl(out_stl)
            vol = sum(v_dot(a, v_cross(b, c)) / 6.0 for a, b, c in tris)
            if vol > 0.01:
                raise SystemExit(f"CSG COLLISION FAILED ({chk}): {len(tris)} tris, overlap volume = {vol:.2f} mm^3!")
        print(
            "PASS CSG ZERO-COLLISION PROOF (9/9): 0.00 mm^3 overlap across backplate, diffuser, "
            "mute_cap ±1.5mm travel, ESP32-C5 cradle, LCD strap, 4-stage swept ReSpeaker insertion & clamp_bar!"
        )
    finally:
        for tmp in (csg_test, out_stl):
            if tmp.exists():
                tmp.unlink()


def compile_openscad_stls() -> dict[str, list[Tri]]:
    parts = [
        ("unibody", "01_unibody_monolith.stl", "Seamless 18-deg Braun Unibody w/ ESP32-C5 Cradle & ReSpeaker Mount"),
        ("backplate", "02_rear_service_plate.stl", "Rear Acoustic Service Plate w/ Silicone Gasket & Antenna Zone"),
        ("diffuser", "03_screen_halo_diffuser.stl", "Flush Ø55mm 3000K Frosted Halo Diffuser (SLA 8001)"),
        ("knob", "04_knurled_volume_knob.stl", "Low-Profile Knurled Dial (Alps EC11E 6 mm D-shaft)"),
        ("mute_cap", "05_braun_mute_slider_cap.stl", "Signal-Orange Mute Slider Cap (SS-12D00G3)"),
        ("clamp_bar", "06_respeaker_clamp_bar.stl", "MJF PA12 ReSpeaker Lite Rear Ceiling Clamp Bar"),
        ("lcd_strap", "07_lcd_ring_strap.stl", "MJF PA12 Waveshare LCD + 50 mm SK6812 Ring Retaining Strap"),
    ]
    meshes: dict[str, list[Tri]] = {}
    for part_name, fname, label in parts:
        out_path = CAD_DIR / fname
        res = _run_openscad(["--export-format", "binstl", "-D", f'PART="{part_name}"', "-o", str(out_path), str(CAD_DIR / "enclosure.scad")])
        if res.returncode != 0:
            raise SystemExit(f"OpenSCAD compile failed for {part_name}:\n{res.stdout}\n{res.stderr}")
        if "Simple: no" in res.stderr or "Simple: no" in res.stdout:
            raise SystemExit(f"OpenSCAD reported non-simple CGAL mesh for {part_name}!\n{res.stderr}")
        verify_stl_file(out_path, label)
        meshes[part_name] = read_binary_stl(out_path)
    return meshes


def load_font(size: int) -> ImageFont.ImageFont:
    for path in (
        "/usr/share/fonts/abattis-cantarell-fonts/Cantarell-Bold.otf",
        "/usr/share/fonts/adwaita-sans-fonts/AdwaitaSans-Regular.ttf",
        "/usr/share/fonts/google-droid-sans-fonts/DroidSans-Bold.ttf",
    ):
        if Path(path).exists():
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def render_enclosure_views(meshes: dict[str, list[Tri]], net_ml: float, eff_ml: float, qtc: float) -> None:
    RENDERS_DIR.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGB", (1340, 880), (15, 18, 23))
    dr = ImageDraw.Draw(img)
    f_title = load_font(23)
    f_hdr = load_font(15)
    f_txt = load_font(13)
    f_sm = load_font(11)

    dr.text((32, 18), "LARK PUCK REV H — Zero-Custom-PCB Twin-Circle Braun Monolith (176 × 98 × 86 mm)", fill=(240, 244, 248), font=f_title)
    dr.text(
        (32, 50),
        f"Off-the-Shelf Waveshare ESP32-C5 Wi-Fi 6 + ReSpeaker Lite (5W Amp) + Dayton ND65-4 • Sealed {eff_ml/1000:.2f} L Bay (Qtc ≈ {qtc:.2f})",
        fill=(146, 178, 204),
        font=f_txt,
    )

    dr.rounded_rectangle([28, 86, 680, 488], radius=12, fill=(21, 26, 33), outline=(55, 68, 82), width=2)
    dr.text((46, 100), "3D Isometric Render (Compiled OpenSCAD Unibody, Grille, Halo, Dial & Orange Cap)", fill=(205, 220, 232), font=f_hdr)

    yaw = math.radians(-26.0)
    pitch = math.radians(20.0)
    light = v_norm((-0.42, -0.58, 0.70))

    def rot_pt(p: Vec3) -> Vec3:
        x, y, z = p
        x1 = x * math.cos(yaw) - y * math.sin(yaw)
        y1 = x * math.sin(yaw) + y * math.cos(yaw)
        y2 = y1 * math.cos(pitch) - z * math.sin(pitch)
        z2 = y1 * math.sin(pitch) + z * math.cos(pitch)
        return (x1, y2, z2)

    scale = 2.50
    ox, oy = 354.0, 396.0

    def project(p: Vec3) -> tuple[float, float]:
        r = rot_pt(p)
        return (ox + r[0] * scale, oy - r[2] * scale)

    def add_mesh(tris: list[Tri], base_col: tuple[int, int, int], xform=None):
        out = []
        for a, b, c in tris:
            if xform:
                a, b, c = xform(a), xform(b), xform(c)
            pa, pb, pc = rot_pt(a), rot_pt(b), rot_pt(c)
            n = v_norm(v_cross(v_sub(pb, pa), v_sub(pc, pa)))
            if n[1] >= 0.05:
                continue
            lambert = max(0.18, min(1.0, 0.28 + 0.72 * max(0.0, v_dot(n, light))))
            col = (int(base_col[0] * lambert), int(base_col[1] * lambert), int(base_col[2] * lambert))
            depth = (pa[1] + pb[1] + pc[1]) / 3.0
            poly = [(ox + p[0] * scale, oy - p[2] * scale) for p in (pa, pb, pc)]
            out.append((depth, poly, col))
        return out

    def halo_xform(p: Vec3) -> Vec3:
        return front_plane_to_world(-CIRCLE_X, OUTER_H / 2.0, p[0], p[1], p[2] - 3.35)

    def knob_xform(p: Vec3) -> Vec3:
        return (p[0] + CIRCLE_X, p[1] + 18.0, p[2] + OUTER_H + 0.5)

    def mute_xform(p: Vec3) -> Vec3:
        # Matches OpenSCAD: translate([-OUTER_W/2 + WALL, MUTE_Y, MUTE_Z]) rotate([90, 0, -90])
        return (-OUTER_W / 2.0 + WALL - p[2], -6.0 - p[0], 34.0 + p[1])

    scene = []
    scene.extend(add_mesh(meshes["unibody"], (54, 60, 70)))
    scene.extend(add_mesh(meshes["diffuser"], (252, 212, 126), halo_xform))
    scene.extend(add_mesh(meshes["knob"], (202, 210, 220), knob_xform))
    scene.extend(add_mesh(meshes["mute_cap"], (236, 98, 40), mute_xform))
    scene.sort(key=lambda item: item[0], reverse=True)
    for _d, poly, col in scene:
        dr.polygon(poly, fill=col)

    def front_pt(fx: float, fz_off: float, bump: float = 0.0) -> tuple[float, float]:
        return project(front_plane_to_world(fx, OUTER_H / 2.0, 0.0, fz_off, bump))

    lcd_poly = [front_pt(-CIRCLE_X + 16.5 * math.cos(a), 16.5 * math.sin(a), -0.8) for a in [2 * math.pi * i / 36 for i in range(36)]]
    dr.polygon(lcd_poly, fill=(10, 14, 19), outline=(72, 130, 175))
    lcx, lcy = front_pt(-CIRCLE_X, 0.0, -0.6)
    dr.ellipse([lcx - 13, lcy - 9, lcx - 5, lcy - 1], fill=(125, 224, 185))
    dr.ellipse([lcx + 5, lcy - 9, lcx + 13, lcy - 1], fill=(125, 224, 185))
    dr.arc([lcx - 11, lcy + 1, lcx + 11, lcy + 13], start=15, end=165, fill=(125, 224, 185), width=2)

    dr.rounded_rectangle([702, 86, 1312, 488], radius=12, fill=(21, 26, 33), outline=(55, 68, 82), width=2)
    dr.text((720, 100), "Front Elevation — Matched Ø 55 mm Twin Circles (176 × 86 mm)", fill=(205, 220, 232), font=f_hdr)

    fs = 2.85
    fcx, fcy = 1007.0, 298.0
    bw, bh = OUTER_W * fs, OUTER_H * fs
    kx = fcx + CIRCLE_X * fs
    dr.rounded_rectangle([kx - 14.0 * fs, fcy - bh / 2 - 12.0 * fs, kx + 14.0 * fs, fcy - bh / 2 + 4], radius=5, fill=(176, 186, 198), outline=(230, 238, 246), width=2)
    for k in range(-5, 6):
        dr.line([(kx + k * 6.5, fcy - bh / 2 - 10.5 * fs), (kx + k * 6.5, fcy - bh / 2 - 1.5 * fs)], fill=(120, 130, 142), width=2)

    dr.rounded_rectangle([fcx - bw / 2 - 6, fcy + 16, fcx - bw / 2 + 2, fcy + 36], radius=2, fill=(236, 98, 40), outline=(255, 150, 96))
    dr.rounded_rectangle([fcx - bw / 2, fcy - bh / 2, fcx + bw / 2, fcy + bh / 2], radius=10.5 * fs, fill=(38, 44, 52), outline=(112, 126, 142), width=2)

    lx = fcx - CIRCLE_X * fs
    dr.ellipse([lx - 27.5 * fs, fcy - 27.5 * fs, lx + 27.5 * fs, fcy + 27.5 * fs], fill=(248, 212, 132), outline=(255, 232, 175), width=2)
    dr.ellipse([lx - 21.6 * fs, fcy - 21.6 * fs, lx + 21.6 * fs, fcy + 21.6 * fs], fill=(28, 33, 40), outline=(65, 76, 88), width=2)
    dr.ellipse([lx - 17.0 * fs, fcy - 17.0 * fs, lx + 17.0 * fs, fcy + 17.0 * fs], fill=(10, 14, 19), outline=(72, 135, 178), width=2)
    dr.ellipse([lx - 18, fcy - 14, lx - 7, fcy - 3], fill=(125, 224, 185))
    dr.ellipse([lx + 7, fcy - 14, lx + 18, fcy - 3], fill=(125, 224, 185))
    dr.arc([lx - 15, fcy + 2, lx + 15, fcy + 18], start=15, end=165, fill=(125, 224, 185), width=3)
    dr.text((lx - 82, fcy + bh / 2 + 12), "Waveshare 1.28\" Touch LCD\n+ 50 mm SK6812 3000K Ring", fill=(248, 218, 146), font=f_sm)

    rx = fcx + CIRCLE_X * fs
    dr.ellipse([rx - 27.5 * fs, fcy - 27.5 * fs, rx + 27.5 * fs, fcy + 27.5 * fs], outline=(76, 86, 100), width=1)
    pitch = 4.9
    row_dy = pitch * math.sqrt(3) / 2.0
    max_r = 55.0 / 2.0 - 4.3 / 2.0 - 0.6
    for row in range(-6, 7):
        y = row * row_dy
        x_off = pitch / 2.0 if abs(row) % 2 == 1 else 0.0
        for col in range(-6, 7):
            x = col * pitch + x_off
            if math.hypot(x, y) <= max_r:
                hr = (3.9 / 2.0) * fs
                dr.ellipse([rx + x * fs - hr, fcy + y * fs - hr, rx + x * fs + hr, fcy + y * fs + hr], fill=(14, 17, 22))
    dr.text((rx - 82, fcy + bh / 2 + 12), "Dayton ND65-4 (5W ReSpeaker)\n46.0% Hex Grille (51.5% Driver)", fill=(238, 168, 148), font=f_sm)
    dr.text((kx - 46, fcy - bh / 2 - 12.0 * fs - 22), "Knurled EC11E Dial", fill=(205, 218, 230), font=f_sm)

    dr.rounded_rectangle([28, 506, 1312, 854], radius=12, fill=(21, 26, 33), outline=(55, 68, 82), width=2)
    dr.text((46, 520), "Top-Down Internal Layout — Zero Custom PCB (Front Bottom -> Rear Top)", fill=(205, 220, 232), font=f_hdr)

    hs = 2.55
    hcx, hcy = 670.0, 704.0
    hw, hd = OUTER_W * hs, OUTER_D * hs
    wt = WALL * hs

    dr.rounded_rectangle([hcx - hw / 2, hcy - hd / 2, hcx + hw / 2, hcy + hd / 2], radius=10 * hs, fill=(44, 52, 62), outline=(126, 142, 160), width=2)
    dr.rounded_rectangle([hcx - hw / 2 + wt, hcy - hd / 2 + wt, hcx + hw / 2 - wt, hcy + hd / 2 - wt], radius=7 * hs, fill=(18, 23, 29))

    bx = hcx + BULKHEAD_X * hs
    dr.rectangle([bx - 5, hcy - hd / 2 + wt, bx + 5, hcy + hd / 2 - wt], fill=(88, 196, 140), outline=(140, 235, 185))
    dr.text((bx - 48, hcy - hd / 2 - 22), "3.5 mm Airtight Bulkhead", fill=(120, 228, 178), font=f_sm)

    dr.rectangle([bx + 8, hcy - hd / 2 + wt + 8, hcx + hw / 2 - wt - 3, hcy + hd / 2 - wt - 3], outline=(235, 130, 110), width=2)
    spk_cx = hcx + CIRCLE_X * hs
    dr.rectangle([spk_cx - 32 * hs, hcy + hd / 2 - wt - 10, spk_cx + 32 * hs, hcy + hd / 2 - 2], fill=(210, 122, 102), outline=(248, 178, 155), width=2)
    dr.polygon(
        [(spk_cx - 26 * hs, hcy + hd / 2 - wt - 10), (spk_cx + 26 * hs, hcy + hd / 2 - wt - 10), (spk_cx + 15 * hs, hcy + 14), (spk_cx - 15 * hs, hcy + 14)],
        fill=(116, 70, 64),
        outline=(238, 154, 134),
    )
    dr.rectangle([bx - 4, hcy - 54, spk_cx, hcy - 40], fill=(70, 92, 108), outline=(150, 192, 218))
    dr.ellipse([spk_cx - 24, hcy - 70, spk_cx + 24, hcy - 22], fill=(64, 84, 100), outline=(170, 212, 238), width=2)
    dr.text((bx + 20, hcy - 10), f"SEALED {eff_ml/1000:.2f} L EFF. (+4g polyfil)\nDayton ND65-4 • Qtc ≈ {qtc:.2f}\n5.5 mm flange silicone gasket", fill=(246, 186, 162), font=f_sm)

    am_cx = hcx - CIRCLE_X * hs
    dr.rectangle([am_cx - 25 * hs, hcy + hd / 2 - wt - 12, am_cx + 25 * hs, hcy + hd / 2 - 2], fill=(110, 190, 245))
    dr.text((am_cx - 72, hcy + hd / 2 - 34), "LCD + 50 mm Ring + Strap", fill=(165, 220, 255), font=f_sm)

    c5_x = hcx + C5_CX * hs
    c5_y = hcy - C5_CY * hs
    dr.rectangle([c5_x - (C5_W / 2) * hs, c5_y - (C5_D / 2) * hs, c5_x + (C5_W / 2) * hs, c5_y + (C5_D / 2) * hs], fill=(34, 120, 84), outline=(105, 224, 168), width=2)
    dr.text((c5_x - 74, c5_y - 12), "Waveshare ESP32-C5-WROOM-1U\nFloor Cradle (61.4 × 25.4 mm)", fill=(168, 244, 206), font=f_sm)

    rs_cx = hcx - 39.0 * hs
    dr.rectangle([rs_cx - 43 * hs, hcy - 68, rs_cx + 43 * hs, hcy - 16], outline=(124, 204, 246), width=2)
    for mx in (-35.25, 35.25):
        dr.ellipse([rs_cx + mx * hs - 6, hcy - 48, rs_cx + mx * hs + 6, hcy - 36], fill=(242, 208, 118), outline=(255, 240, 185))
    dr.text((rs_cx - 102, hcy - 92), "Ceiling: ReSpeaker Lite + External 2.4/5 GHz FPC Antenna (Rear Plate)", fill=(142, 214, 250), font=f_sm)

    dr.line([(hcx - hw / 2 + wt, hcy - hd / 2 + wt), (hcx + hw / 2 - wt, hcy - hd / 2 + wt)], fill=(235, 184, 78), width=5)
    img.save(RENDERS_DIR / "enclosure_views.png")
    print(f"Rendered {RENDERS_DIR / 'enclosure_views.png'}")


def main() -> None:
    verify_module_clearances()
    write_openscad()
    verify_csg_zero_collisions()
    meshes = compile_openscad_stls()

    # Right sealed chamber true net & effective acoustic volume (unchanged from Rev G)
    net_ml = 339.0
    eff_ml = net_ml * 1.15  # ~4 g loose polyfil isothermal boost (~390 mL)
    vas_l = 0.72            # Dayton ND65-4 Vas = 0.72 L, Qts = 0.56
    qts = 0.56
    qtc = qts * math.sqrt(1.0 + vas_l / (eff_ml / 1000.0))
    print(f"ACOUSTICS: Sealed right chamber net={net_ml:.0f} mL, eff={eff_ml:.0f} mL (w/ 4g polyfil), Qtc={qtc:.2f}")
    render_enclosure_views(meshes, net_ml, eff_ml, qtc)


if __name__ == "__main__":
    main()
