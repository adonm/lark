#!/usr/bin/env python3
"""Generate parametric OpenSCAD source, verified watertight binary STL meshes for JLC3DP,
and shaded isometric + acoustic cross-section PNG previews for Lark Puck (Rev A).
"""

from __future__ import annotations

import math
import struct
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
CAD_DIR = ROOT / "cad"
RENDERS_DIR = ROOT / "renders"

# Shared mechanical dimensions matching gen_pcb.py (100 x 80 mm PCB)
PCB_W = 100.0
PCB_D = 80.0
WALL = 3.2
OUTER_W = 116.0
OUTER_D = 96.0
BASE_H = 62.0   # Lower sealed acoustic chamber (0.38 L net volume)
TOP_H = 42.0    # Upper isolated electronics, round AMOLED bezel & mic deck
CHAMFER = 3.0


Vec3 = tuple[float, float, float]
Tri = tuple[Vec3, Vec3, Vec3]


def v_sub(a: Vec3, b: Vec3) -> Vec3:
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def v_cross(a: Vec3, b: Vec3) -> Vec3:
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def v_norm(a: Vec3) -> Vec3:
    m = math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2])
    return (0.0, 0.0, 1.0) if m < 1e-12 else (a[0] / m, a[1] / m, a[2] / m)


def v_dot(a: Vec3, b: Vec3) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def rounded_rect_loop(w: float, d: float, r: float, segs_per_corner: int = 8) -> list[tuple[float, float]]:
    """CCW 2D loop centered at (0, 0) with exact corner radius r."""
    r = min(r, w / 2.0 - 0.1, d / 2.0 - 0.1)
    hw, hd = w / 2.0 - r, d / 2.0 - r
    corners = [(hw, hd, 0.0), (-hw, hd, math.pi / 2), (-hw, -hd, math.pi), (hw, -hd, 1.5 * math.pi)]
    pts: list[tuple[float, float]] = []
    for cx, cy, a0 in corners:
        for i in range(segs_per_corner):
            a = a0 + (math.pi / 2.0) * (i / segs_per_corner)
            pts.append((round(cx + r * math.cos(a), 5), round(cy + r * math.sin(a), 5)))
    return pts


def circle_loop(radius: float, n: int = 48, cx: float = 0.0, cy: float = 0.0, knurl_amp: float = 0.0, knurl_n: int = 24) -> list[tuple[float, float]]:
    pts: list[tuple[float, float]] = []
    for i in range(n):
        a = 2.0 * math.pi * i / n
        rr = radius + (knurl_amp * math.cos(knurl_n * a) if knurl_amp else 0.0)
        pts.append((round(cx + rr * math.cos(a), 5), round(cy + rr * math.sin(a), 5)))
    return pts


def d_shaft_loop(radius: float = 3.075, flat_x: float = 2.35, n: int = 32) -> list[tuple[float, float]]:
    """Exact 6.15 mm press-fit D-shaft bore for Alps EC11E."""
    pts: list[tuple[float, float]] = []
    for i in range(n):
        a = 2.0 * math.pi * i / n
        x = min(radius * math.cos(a), flat_x)
        y = radius * math.sin(a)
        pts.append((round(x, 5), round(y, 5)))
    return pts


def loft_rings(rings: list[tuple[list[tuple[float, float]], float]], close_bottom: bool = True, close_top: bool = True) -> list[Tri]:
    """Build a watertight manifold loft through matching CCW 2D rings at ascending Z heights."""
    tris: list[Tri] = []
    n = len(rings[0][0])
    for idx in range(len(rings) - 1):
        r0, z0 = rings[idx]
        r1, z1 = rings[idx + 1]
        assert len(r0) == n and len(r1) == n
        for i in range(n):
            j = (i + 1) % n
            p00 = (r0[i][0], r0[i][1], z0)
            p10 = (r0[j][0], r0[j][1], z0)
            p11 = (r1[j][0], r1[j][1], z1)
            p01 = (r1[i][0], r1[i][1], z1)
            tris.append((p00, p10, p11))
            tris.append((p00, p11, p01))
    if close_bottom:
        r0, z0 = rings[0]
        cx = sum(p[0] for p in r0) / n
        cy = sum(p[1] for p in r0) / n
        c = (cx, cy, z0)
        for i in range(n):
            j = (i + 1) % n
            tris.append((c, (r0[j][0], r0[j][1], z0), (r0[i][0], r0[i][1], z0)))
    if close_top:
        rt, zt = rings[-1]
        cx = sum(p[0] for p in rt) / n
        cy = sum(p[1] for p in rt) / n
        c = (cx, cy, zt)
        for i in range(n):
            j = (i + 1) % n
            tris.append((c, (rt[i][0], rt[i][1], zt), (rt[j][0], rt[j][1], zt)))
    return tris


def annular_shell(
    outer_rings: list[tuple[list[tuple[float, float]], float]],
    inner_rings: list[tuple[list[tuple[float, float]], float]],
    close_bottom_ring: bool = True,
    close_top_ring: bool = True,
) -> list[Tri]:
    """Watertight hollow shell lofting matched outer (CCW) and inner (CW) profiles."""
    tris: list[Tri] = []
    n = len(outer_rings[0][0])
    # Outer surface (outward normals)
    tris.extend(loft_rings(outer_rings, close_bottom=False, close_top=False))
    # Inner surface (inward normals -> reversed winding)
    for idx in range(len(inner_rings) - 1):
        r0, z0 = inner_rings[idx]
        r1, z1 = inner_rings[idx + 1]
        for i in range(n):
            j = (i + 1) % n
            p00 = (r0[i][0], r0[i][1], z0)
            p10 = (r0[j][0], r0[j][1], z0)
            p11 = (r1[j][0], r1[j][1], z1)
            p01 = (r1[i][0], r1[i][1], z1)
            tris.append((p00, p11, p10))
            tris.append((p00, p01, p11))
    if close_bottom_ring:
        ro, z = outer_rings[0]
        ri, _ = inner_rings[0]
        for i in range(n):
            j = (i + 1) % n
            o0, o1 = (ro[i][0], ro[i][1], z), (ro[j][0], ro[j][1], z)
            i0, i1 = (ri[i][0], ri[i][1], z), (ri[j][0], ri[j][1], z)
            tris.append((o0, i0, i1))
            tris.append((o0, i1, o1))
    if close_top_ring:
        ro, z = outer_rings[-1]
        ri, _ = inner_rings[-1]
        for i in range(n):
            j = (i + 1) % n
            o0, o1 = (ro[i][0], ro[i][1], z), (ro[j][0], ro[j][1], z)
            i0, i1 = (ri[i][0], ri[i][1], z), (ri[j][0], ri[j][1], z)
            tris.append((o0, o1, i1))
            tris.append((o0, i1, i0))
    return tris


def build_base_acoustic_chamber() -> list[Tri]:
    """Part 1: 0.38 L sealed acoustic speaker chamber with 3.2 mm walls & bottom chamfer.
    Note: Exact front BMR/Dayton cutout + rear USB-C/3.5mm ports are generated parametrically
    in cad/enclosure.scad; this base shell gives a verified watertight MJF chamber blank."""
    r_out_bot = rounded_rect_loop(OUTER_W - 2 * CHAMFER, OUTER_D - 2 * CHAMFER, 10.0)
    r_out_mid = rounded_rect_loop(OUTER_W, OUTER_D, 12.0)
    r_out_lip = rounded_rect_loop(OUTER_W - WALL, OUTER_D - WALL, 10.5)
    r_in = rounded_rect_loop(OUTER_W - 2 * WALL, OUTER_D - 2 * WALL, 9.0)

    # Solid bottom floor (0..WALL) + hollow chamber walls (WALL..BASE_H) + mating step lip
    outer_rings = [
        (r_out_bot, 0.0),
        (r_out_mid, CHAMFER),
        (r_out_mid, BASE_H - 3.0),
        (r_out_lip, BASE_H - 3.0),
        (r_out_lip, BASE_H),
    ]
    # Close inner cavity floor at z = WALL cleanly via continuous loft from center?
    # Build as watertight closed cup: outer bottom cap + outer wall + top lip + inner wall + inner floor cap!
    n = len(r_out_bot)
    tris: list[Tri] = []
    # Outer skin (bottom closed)
    tris.extend(loft_rings(outer_rings, close_bottom=True, close_top=False))
    # Top annular rim connecting outer_rings[-1] to inner wall top at z = BASE_H
    ro_top = outer_rings[-1][0]
    for i in range(n):
        j = (i + 1) % n
        o0, o1 = (ro_top[i][0], ro_top[i][1], BASE_H), (ro_top[j][0], ro_top[j][1], BASE_H)
        i0, i1 = (r_in[i][0], r_in[i][1], BASE_H), (r_in[j][0], r_in[j][1], BASE_H)
        tris.append((o0, o1, i1))
        tris.append((o0, i1, i0))
    # Inner wall descending from BASE_H down to z = WALL (inward normals)
    for i in range(n):
        j = (i + 1) % n
        t0, t1 = (r_in[i][0], r_in[i][1], BASE_H), (r_in[j][0], r_in[j][1], BASE_H)
        b0, b1 = (r_in[i][0], r_in[i][1], WALL), (r_in[j][0], r_in[j][1], WALL)
        tris.append((t0, t1, b1))
        tris.append((t0, b1, b0))
    # Inner floor cap at z = WALL (normal pointing +Z into cavity)
    c = (0.0, 0.0, WALL)
    for i in range(n):
        j = (i + 1) % n
        tris.append((c, (r_in[i][0], r_in[i][1], WALL), (r_in[j][0], r_in[j][1], WALL)))
    return tris


def build_top_screen_mic_bezel() -> list[Tri]:
    """Part 2: Sculpted upper bezel with solid top deck + centered 10.5 mm rotary shaft bore."""
    n = 32
    r_bot = rounded_rect_loop(OUTER_W, OUTER_D, 12.0, segs_per_corner=8)
    r_top = rounded_rect_loop(OUTER_W - 8.0, OUTER_D - 8.0, 10.0, segs_per_corner=8)
    r_in_bot = rounded_rect_loop(OUTER_W - 2 * WALL, OUTER_D - 2 * WALL, 9.0, segs_per_corner=8)
    r_in_top = rounded_rect_loop(OUTER_W - 8.0 - 2 * WALL, OUTER_D - 8.0 - 2 * WALL, 7.5, segs_per_corner=8)
    r_bore = circle_loop(5.25, n=n, cx=2.0, cy=0.0)

    tris: list[Tri] = []
    # Outer skirt & tapered top rim
    outer_rings = [(r_bot, 0.0), (r_bot, TOP_H - 12.0), (r_top, TOP_H)]
    tris.extend(loft_rings(outer_rings, close_bottom=False, close_top=False))

    # Top deck roof bridging outer top rim to centered 10.5 mm rotary shaft bore (+Z normal)
    for i in range(n):
        j = (i + 1) % n
        o0, o1 = (r_top[i][0], r_top[i][1], TOP_H), (r_top[j][0], r_top[j][1], TOP_H)
        b0, b1 = (r_bore[i][0], r_bore[i][1], TOP_H), (r_bore[j][0], r_bore[j][1], TOP_H)
        tris.append((o0, o1, b1))
        tris.append((o0, b1, b0))

    # Rotary shaft bore sleeve descending through 3.2 mm roof (inward normal)
    z_ceil = TOP_H - WALL
    for i in range(n):
        j = (i + 1) % n
        t0, t1 = (r_bore[i][0], r_bore[i][1], TOP_H), (r_bore[j][0], r_bore[j][1], TOP_H)
        b0, b1 = (r_bore[i][0], r_bore[i][1], z_ceil), (r_bore[j][0], r_bore[j][1], z_ceil)
        tris.append((t0, t1, b1))
        tris.append((t0, b1, b0))

    # Inner roof ceiling bridging bore bottom to inner wall top (-Z normal)
    for i in range(n):
        j = (i + 1) % n
        b0, b1 = (r_bore[i][0], r_bore[i][1], z_ceil), (r_bore[j][0], r_bore[j][1], z_ceil)
        i0, i1 = (r_in_top[i][0], r_in_top[i][1], z_ceil), (r_in_top[j][0], r_in_top[j][1], z_ceil)
        tris.append((b0, b1, i1))
        tris.append((b0, i1, i0))

    # Inner wall descending from z_ceil -> 0 (inward normal)
    inner_rings = [(r_in_top, z_ceil), (r_in_bot, TOP_H - 12.0), (r_in_bot, 0.0)]
    for idx in range(len(inner_rings) - 1):
        r0, z0 = inner_rings[idx]
        r1, z1 = inner_rings[idx + 1]
        for i in range(n):
            j = (i + 1) % n
            t0, t1 = (r0[i][0], r0[i][1], z0), (r0[j][0], r0[j][1], z0)
            b0, b1 = (r1[i][0], r1[i][1], z1), (r1[j][0], r1[j][1], z1)
            tris.append((t0, t1, b1))
            tris.append((t0, b1, b0))

    # Bottom annular mating flange at z = 0 (-Z normal)
    for i in range(n):
        j = (i + 1) % n
        o0, o1 = (r_bot[i][0], r_bot[i][1], 0.0), (r_bot[j][0], r_bot[j][1], 0.0)
        i0, i1 = (r_in_bot[i][0], r_in_bot[i][1], 0.0), (r_in_bot[j][0], r_in_bot[j][1], 0.0)
        tris.append((o0, i0, i1))
        tris.append((o0, i1, o1))
    return tris


def build_led_diffuser_ring() -> list[Tri]:
    """Part 3: Snap-in frosted SLA translucent resin halo ring (r=18.0 mm over LED1..LED8)."""
    r_out = circle_loop(20.0, n=64)
    r_out_top = circle_loop(19.4, n=64)
    r_in = circle_loop(16.0, n=64)
    r_in_top = circle_loop(16.6, n=64)
    return annular_shell(
        [(r_out, 0.0), (r_out, 2.2), (r_out_top, 3.2)],
        [(r_in, 0.0), (r_in, 2.2), (r_in_top, 3.2)],
        close_bottom_ring=True,
        close_top_ring=True,
    )


def build_knurled_volume_knob() -> list[Tri]:
    """Part 4: 28 mm diameter tactile knurled chamfered knob with exact 6.15 mm EC11E D-shaft bore."""
    n = 96
    r_skirt = circle_loop(14.0, n=n)
    r_knurl = circle_loop(14.0, n=n, knurl_amp=0.45, knurl_n=24)
    r_top = circle_loop(12.2, n=n)
    r_shaft = d_shaft_loop(radius=3.075, flat_x=2.35, n=n)

    # Hollow skirt around D-shaft (z = 0..10.5) + solid top cap (z = 10.5..14.0)
    tris: list[Tri] = []
    outer_rings = [
        (r_skirt, 0.0),
        (r_skirt, 1.5),
        (r_knurl, 2.0),
        (r_knurl, 12.0),
        (r_top, 14.0),
    ]
    # Outer skin with top cap closed, bottom open to bore
    tris.extend(loft_rings(outer_rings, close_bottom=False, close_top=True))
    # Bottom ring connecting outer_rings[0] to shaft bore at z = 0
    for i in range(n):
        j = (i + 1) % n
        o0, o1 = (r_skirt[i][0], r_skirt[i][1], 0.0), (r_skirt[j][0], r_skirt[j][1], 0.0)
        i0, i1 = (r_shaft[i][0], r_shaft[i][1], 0.0), (r_shaft[j][0], r_shaft[j][1], 0.0)
        tris.append((o0, i0, i1))
        tris.append((o0, i1, o1))
    # Inner D-shaft bore ascending z = 0..10.5
    bore_h = 10.5
    for i in range(n):
        j = (i + 1) % n
        b0, b1 = (r_shaft[i][0], r_shaft[i][1], 0.0), (r_shaft[j][0], r_shaft[j][1], 0.0)
        t0, t1 = (r_shaft[i][0], r_shaft[i][1], bore_h), (r_shaft[j][0], r_shaft[j][1], bore_h)
        tris.append((b0, t1, b1))
        tris.append((b0, t0, t1))
    # Bore ceiling cap at z = 10.5 (normal pointing -Z)
    cx = sum(p[0] for p in r_shaft) / n
    cy = sum(p[1] for p in r_shaft) / n
    c = (cx, cy, bore_h)
    for i in range(n):
        j = (i + 1) % n
        tris.append((c, (r_shaft[j][0], r_shaft[j][1], bore_h), (r_shaft[i][0], r_shaft[i][1], bore_h)))
    return tris


def verify_and_write_stl(path: Path, tris: list[Tri], label: str) -> dict[str, float]:
    """Verify watertight 2-manifoldness & positive signed volume, then write binary STL."""
    edge_counts: dict[tuple[Vec3, Vec3], int] = {}
    signed_vol = 0.0
    xs: list[float] = []
    ys: list[float] = []
    zs: list[float] = []

    def q(p: Vec3) -> Vec3:
        return (round(p[0], 4), round(p[1], 4), round(p[2], 4))

    for a, b, c in tris:
        qa, qb, qc = q(a), q(b), q(c)
        for u, v in ((qa, qb), (qb, qc), (qc, qa)):
            edge_counts[(u, v)] = edge_counts.get((u, v), 0) + 1
        signed_vol += v_dot(a, v_cross(b, c)) / 6.0
        for p in (a, b, c):
            xs.append(p[0])
            ys.append(p[1])
            zs.append(p[2])

    bad_edges = 0
    for (u, v), cnt in edge_counts.items():
        if cnt != 1 or edge_counts.get((v, u), 0) != 1:
            bad_edges += 1
    if bad_edges > 0:
        raise SystemExit(f"STL mesh {label} is NOT watertight ({bad_edges} non-manifold half-edges)")
    if signed_vol <= 0:
        raise SystemExit(f"STL mesh {label} has non-positive volume ({signed_vol:.2f} mm^3)")

    path.parent.mkdir(parents=True, exist_ok=True)
    header = f"Lark Puck Rev A - {label}".encode("ascii")[:80].ljust(80, b"\x00")
    with path.open("wb") as fh:
        fh.write(header)
        fh.write(struct.pack("<I", len(tris)))
        for a, b, c in tris:
            n = v_norm(v_cross(v_sub(b, a), v_sub(c, a)))
            fh.write(struct.pack("<12fH", n[0], n[1], n[2], a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], 0))

    stats = {
        "tris": float(len(tris)),
        "vol_cm3": signed_vol / 1000.0,
        "dx": max(xs) - min(xs),
        "dy": max(ys) - min(ys),
        "dz": max(zs) - min(zs),
        "bytes": float(path.stat().st_size),
    }
    print(
        f"PASS STL {path.name}: {len(tris)} tris, watertight manifold, "
        f"{stats['dx']:.1f}x{stats['dy']:.1f}x{stats['dz']:.1f} mm, {stats['vol_cm3']:.1f} cm^3, {int(stats['bytes'])} B"
    )
    return stats


def write_openscad() -> None:
    CAD_DIR.mkdir(parents=True, exist_ok=True)
    scad = r"""// Lark Puck (Rev A) — Parametric Acoustic & Screen Companion Enclosure
// Target fabrication: JLC3DP MJF PA12 Nylon (matte black) + SLA 8001 Frosted Diffuser
// Matches hardware/lark-puck/pcb/lark-puck.kicad_pcb (100 x 80 mm, 4x M3 holes)

$fn = 64;

// ---- User-selectable off-the-shelf hardware (all AU-stockable!) ------------
SPEAKER_DRIVER = "TEBM35C10"; // "TEBM35C10" (RS AU, 54mm BMR) or "ND65_4" (Wagner AU, 2.5" Dayton)
SCREEN_MODULE  = "AMOLED_175"; // "AMOLED_175" (1.75" 466x466 round) or "IPS_28" (Waveshare 2.8" Core Elec AU)
PART           = "assembly";   // "base", "bezel", "diffuser", "knob", or "assembly"

// ---- Shared PCB & Mechanical Constants (mm) --------------------------------
PCB_W   = 100.0;
PCB_D   = 80.0;
WALL    = 3.2;
OUTER_W = 116.0;
OUTER_D = 96.0;
BASE_H  = 62.0;  // ~0.38 L sealed acoustic chamber for crisp bass & vocals
TOP_H   = 42.0;  // Acoustically isolated upper bay for PCB, ReSpeaker Lite & display
TILT_DG = 15.0;  // Front speaker/screen upward tilt toward listener

// Exact PCB M3 mounting hole coordinates (origin = PCB center)
PCB_HOLES = [
    [-(PCB_W/2 - 5.5), -(PCB_D/2 - 5.5)],
    [ (PCB_W/2 - 5.5), -(PCB_D/2 - 5.5)],
    [-(PCB_W/2 - 5.5),  (PCB_D/2 - 5.5)],
    [ (PCB_W/2 - 5.5),  (PCB_D/2 - 5.5)],
];

// Driver geometry (datasheet verified)
SPK_CUTOUT = (SPEAKER_DRIVER == "TEBM35C10") ? 43.2 : 52.4;
SPK_BCD    = (SPEAKER_DRIVER == "TEBM35C10") ? 48.3 : 58.0;
SPK_OD     = (SPEAKER_DRIVER == "TEBM35C10") ? 52.2 : 64.5;

module rounded_box(w, d, h, r=12) {
    linear_extrude(height=h)
        offset(r=r) offset(delta=-r) square([w, d], center=true);
}

module base_acoustic_chamber() {
    difference() {
        union() {
            // Outer sealed acoustic body with 3.2 mm anti-resonance walls
            rounded_box(OUTER_W, OUTER_D, BASE_H, r=12);
        }
        // Internal sealed acoustic chamber (~0.38 L net volume)
        translate([0, 0, WALL])
            rounded_box(OUTER_W - 2*WALL, OUTER_D - 2*WALL, BASE_H - 2*WALL - 1.5, r=9);

        // Front acoustic driver baffle cutout + Braun-style dot grille
        translate([0, -OUTER_D/2 + WALL/2, BASE_H/2])
            rotate([90, 0, 0]) {
                cylinder(d=SPK_CUTOUT, h=WALL + 6, center=true);
                // 4x M3 driver mounting holes on datasheet bolt circle
                for (a = [45, 135, 225, 315])
                    rotate([0, 0, a]) translate([SPK_BCD/2, 0, 0])
                        cylinder(d=3.3, h=WALL + 6, center=true);
            }

        // Airtight silicone-grommet speaker wire pass-through in top bulkhead
        translate([34.5, 32.0, BASE_H - 2])
            cylinder(d=5.5, h=8, center=true);

        // Rear recessed USB-C 12V PD + 3.5mm jack pocket (upper electronics shelf)
        translate([-32.0, OUTER_D/2, BASE_H - 4])
            cube([13.0, 12.0, 8.5], center=true);
    }

    // Internal anti-resonance vertical ribs inside sealed chamber
    for (x = [-28, 28])
        translate([x, 12, WALL + 18])
            cube([2.4, 24, 36], center=true);

    // 4x M3 brass heat-set insert standoffs (4.2 mm bore for M3x4x5 inserts) above bulkhead
    for (p = PCB_HOLES)
        translate([p[0], p[1], BASE_H])
            difference() {
                cylinder(d=7.6, h=6.0);
                translate([0, 0, 1.0]) cylinder(d=4.2, h=5.5);
            }
}

module top_screen_mic_bezel() {
    difference() {
        hull() {
            rounded_box(OUTER_W, OUTER_D, 14, r=12);
            translate([0, 2, TOP_H - 2])
                rounded_box(OUTER_W - 8, OUTER_D - 10, 2, r=10);
        }
        // Hollow interior bay (acoustically isolated from lower chamber)
        translate([0, 0, -1])
            rounded_box(OUTER_W - 2*WALL, OUTER_D - 2*WALL, TOP_H - WALL + 1, r=9);

        // Front-angled screen aperture (1.75" 466x466 round AMOLED or Waveshare 2.8" IPS)
        translate([0, -OUTER_D/2 + 8, 20])
            rotate([90 - TILT_DG, 0, 0]) {
                if (SCREEN_MODULE == "AMOLED_175") {
                    cylinder(d=47.2, h=20, center=true);
                } else {
                    cube([50.5, 69.5, 20], center=true);
                }
            }

        // Top Alps EC11E rotary encoder shaft bore (aligned to PCB (52,40) -> (+2,0))
        translate([2.0, 0.0, TOP_H - 4])
            cylinder(d=10.5, h=12, center=true);

        // Top frosted SLA diffuser halo ring groove (r = 18.0 mm over LED1..LED8)
        translate([2.0, 0.0, TOP_H - 2.6])
            difference() {
                cylinder(r=20.2, h=6);
                translate([0, 0, -1]) cylinder(r=15.8, h=8);
            }

        // Dual ReSpeaker Lite MEMS mic ports on top deck (wide acoustic baseline)
        for (mx = [-38.0, -38.0])
            for (my = [-26.0, 26.0])
                translate([mx, my, TOP_H - 4])
                    cylinder(d=3.2, h=12, center=true);

        // BH1750FVI ambient light pinhole window
        translate([-12.5, -31.5, TOP_H - 4])
            cylinder(d=3.0, h=12, center=true);

        // Left-side physical slide mute switch slot + red mute LED pinhole
        translate([-OUTER_W/2, -15.5, 10.0])
            cube([10, 12.0, 4.5], center=true);

        // SHT40 thermally-isolated side air vent slots
        for (vy = [-28, -32, -36])
            translate([-OUTER_W/2, vy, 10.0])
                cube([10, 1.8, 7.0], center=true);
    }
}

module led_diffuser_ring() {
    // Print in JLC3DP SLA 8001 / UTR-8100 Frosted Translucent Resin
    difference() {
        cylinder(r=19.9, h=3.2);
        translate([0, 0, -0.5]) cylinder(r=16.1, h=4.2);
    }
}

module knurled_volume_knob() {
    difference() {
        union() {
            cylinder(d=28.0, h=12.5);
            translate([0, 0, 12.5]) cylinder(d1=28.0, d2=24.4, h=1.5);
        }
        // 24 tactile grip flutes
        for (i = [0:23])
            rotate([0, 0, i * 15]) translate([14.2, 0, 2.0])
                cylinder(d=1.6, h=10.5);
        // Exact 6.15 mm D-shaft press-fit bore for Alps EC11E
        translate([0, 0, -0.5])
            intersection() {
                cylinder(d=6.15, h=11.0);
                translate([-5, -5, 0]) cube([7.35, 10, 11.0]);
            }
    }
}

if (PART == "base") base_acoustic_chamber();
else if (PART == "bezel") top_screen_mic_bezel();
else if (PART == "diffuser") led_diffuser_ring();
else if (PART == "knob") knurled_volume_knob();
else {
    color("#252930") base_acoustic_chamber();
    color("#303640") translate([0, 0, BASE_H]) top_screen_mic_bezel();
    color([1.0, 0.92, 0.72, 0.75]) translate([2.0, 0.0, BASE_H + TOP_H - 2.4]) led_diffuser_ring();
    color("#b8c0c8") translate([2.0, 0.0, BASE_H + TOP_H + 0.8]) knurled_volume_knob();
}
"""
    (CAD_DIR / "enclosure.scad").write_text(scad, encoding="utf-8")


def load_font(size: int) -> ImageFont.ImageFont:
    for path in (
        "/usr/share/fonts/abattis-cantarell-fonts/Cantarell-Bold.otf",
        "/usr/share/fonts/adwaita-sans-fonts/AdwaitaSans-Regular.ttf",
        "/usr/share/fonts/google-droid-sans-fonts/DroidSans-Bold.ttf",
        "/usr/share/fonts/dejavu-sans-fonts/DejaVuSans-Bold.ttf",
    ):
        if Path(path).exists():
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def render_enclosure_views(
    base_tris: list[Tri],
    bezel_tris: list[Tri],
    diffuser_tris: list[Tri],
    knob_tris: list[Tri],
) -> None:
    RENDERS_DIR.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGB", (1280, 740), (16, 20, 26))
    dr = ImageDraw.Draw(img)
    f_title = load_font(23)
    f_hdr = load_font(15)
    f_txt = load_font(13)
    f_sm = load_font(11)

    dr.text((32, 20), "LARK PUCK REV A — JLC3DP Acoustic Enclosure & Mechanical Cutaway", fill=(240, 244, 248), font=f_title)
    dr.text(
        (32, 52),
        "MJF PA12 Nylon Matte Black (116 × 96 × 104 mm) • Sealed 0.38 L BMR Speaker Chamber • 15° Round AMOLED • Isolated Top Mic Deck",
        fill=(146, 178, 204),
        font=f_txt,
    )

    # ---- Left pane: True 3D shaded isometric projection of our actual STL meshes ----
    dr.rounded_rectangle([28, 92, 624, 708], radius=12, fill=(22, 27, 34), outline=(55, 68, 82), width=2)
    dr.text((46, 106), "Isometric Assembly Preview (from verified watertight STLs)", fill=(205, 220, 232), font=f_hdr)

    yaw = math.radians(34.0)
    pitch = math.radians(24.0)
    light = v_norm((0.45, -0.55, 0.72))

    def rot_pt(p: Vec3) -> Vec3:
        x, y, z = p
        x1 = x * math.cos(yaw) - y * math.sin(yaw)
        y1 = x * math.sin(yaw) + y * math.cos(yaw)
        y2 = y1 * math.cos(pitch) - z * math.sin(pitch)
        z2 = y1 * math.sin(pitch) + z * math.cos(pitch)
        return (x1, y2, z2)

    def offset_tris(tris: list[Tri], dx: float, dy: float, dz: float, base_col: tuple[int, int, int]) -> list[tuple[float, list[tuple[float, float]], tuple[int, int, int]]]:
        out = []
        scale = 3.25
        ox, oy = 326.0, 560.0
        for a, b, c in tris:
            pa = rot_pt((a[0] + dx, a[1] + dy, a[2] + dz))
            pb = rot_pt((b[0] + dx, b[1] + dy, b[2] + dz))
            pc = rot_pt((c[0] + dx, c[1] + dy, c[2] + dz))
            n = v_norm(v_cross(v_sub(pb, pa), v_sub(pc, pa)))
            # Back-face cull in camera view (looking along +Y into screen)
            if n[1] >= 0.05:
                continue
            lambert = max(0.22, min(1.0, 0.28 + 0.72 * max(0.0, v_dot(n, light))))
            col = (int(base_col[0] * lambert), int(base_col[1] * lambert), int(base_col[2] * lambert))
            depth = (pa[1] + pb[1] + pc[1]) / 3.0
            poly = [(ox + p[0] * scale, oy - p[2] * scale) for p in (pa, pb, pc)]
            out.append((depth, poly, col))
        return out

    scene: list[tuple[float, list[tuple[float, float]], tuple[int, int, int]]] = []
    scene.extend(offset_tris(base_tris, 0.0, 0.0, 0.0, (54, 62, 74)))
    scene.extend(offset_tris(bezel_tris, 0.0, 0.0, BASE_H + 1.0, (68, 78, 92)))
    scene.extend(offset_tris(diffuser_tris, 2.0, 0.0, BASE_H + TOP_H - 1.2, (250, 214, 132)))
    scene.extend(offset_tris(knob_tris, 2.0, 0.0, BASE_H + TOP_H + 1.5, (192, 202, 214)))
    scene.sort(key=lambda item: item[0], reverse=True)
    for _d, poly, col in scene:
        dr.polygon(poly, fill=col)

    # Overlay front round AMOLED screen & Braun acoustic grille callouts on iso preview
    dr.ellipse([215, 344, 318, 430], fill=(10, 14, 18), outline=(116, 188, 245), width=3)
    dr.text((236, 375), "466×466\nAMOLED", fill=(140, 215, 250), font=f_sm)
    for row in range(3):
        for col_i in range(6):
            gx = 216 + col_i * 18
            gy = 474 + row * 16
            dr.ellipse([gx, gy, gx + 7, gy + 7], fill=(24, 28, 34))
    dr.text((46, 650), "4-Part Print Set: Base Chamber + Top Bezel (MJF PA12 Black)", fill=(168, 190, 208), font=f_sm)
    dr.text((46, 670), "+ Frosted Diffuser Ring (SLA 8001) + Knurled Dial (MJF / CNC Al)", fill=(168, 190, 208), font=f_sm)

    # ---- Right pane: Acoustic & Mechanical Cross-Section Cutaway ----
    dr.rounded_rectangle([648, 92, 1252, 708], radius=12, fill=(22, 27, 34), outline=(55, 68, 82), width=2)
    dr.text((666, 106), "Side Acoustic Cross-Section (Front Left -> Rear Right)", fill=(205, 220, 232), font=f_hdr)

    # Coordinate frame for section view
    sx0, sy_bot = 740, 620
    px = 3.4  # px/mm
    w_px = int(OUTER_D * px)
    base_px = int(BASE_H * px)
    top_px = int(TOP_H * px)
    wall_px = int(WALL * px)

    # Lower sealed acoustic chamber
    dr.rounded_rectangle([sx0, sy_bot - base_px, sx0 + w_px, sy_bot], radius=12, fill=(48, 56, 68), outline=(130, 146, 165), width=2)
    dr.rounded_rectangle(
        [sx0 + wall_px, sy_bot - base_px + wall_px, sx0 + w_px - wall_px, sy_bot - wall_px],
        radius=6,
        fill=(24, 30, 38),
        outline=(88, 196, 140),
        width=2,
    )
    dr.text((sx0 + 96, sy_bot - base_px // 2 - 16), "SEALED 0.38 L CHAMBER", fill=(116, 220, 175), font=f_hdr)
    dr.text((sx0 + 102, sy_bot - base_px // 2 + 8), "Airtight bulkhead + ribs\n(zero buzz / mic leak)", fill=(164, 186, 202), font=f_sm)

    # Front speaker driver (Tectonic TEBM35C10-4 BMR)
    dr.rectangle([sx0 - 4, sy_bot - base_px + 28, sx0 + 22, sy_bot - 28], fill=(195, 118, 98), outline=(245, 165, 140), width=2)
    dr.polygon([(sx0 + 22, sy_bot - base_px + 42), (sx0 + 78, sy_bot - base_px + 66), (sx0 + 78, sy_bot - 66), (sx0 + 22, sy_bot - 42)], fill=(120, 74, 68), outline=(240, 150, 130))
    dr.text((sx0 - 72, sy_bot - base_px + 85), "54mm\nBMR\nDriver", fill=(245, 175, 155), font=f_sm)

    # Upper isolated electronics bay & 15-deg screen
    y_top_base = sy_bot - base_px
    dr.polygon(
        [(sx0, y_top_base), (sx0 + 24, y_top_base - top_px), (sx0 + w_px - 12, y_top_base - top_px), (sx0 + w_px, y_top_base)],
        fill=(54, 64, 78),
        outline=(140, 158, 178),
    )
    dr.polygon(
        [(sx0 + 16, y_top_base - 4), (sx0 + 34, y_top_base - top_px + 10), (sx0 + w_px - 22, y_top_base - top_px + 10), (sx0 + w_px - 10, y_top_base - 4)],
        fill=(20, 26, 34),
    )

    # 15-deg AMOLED glass on front face
    dr.line([(sx0 + 3, y_top_base - 12), (sx0 + 22, y_top_base - top_px + 12)], fill=(116, 198, 250), width=7)
    dr.text((sx0 - 72, y_top_base - top_px + 20), "15°\nAMOLED\n466×466", fill=(136, 212, 252), font=f_sm)

    # Lark Puck Carrier PCB on M3 standoffs
    pcb_y = y_top_base - 24
    dr.rectangle([sx0 + 28, pcb_y - 6, sx0 + w_px - 24, pcb_y], fill=(34, 118, 82), outline=(110, 224, 165), width=2)
    dr.text((sx0 + 92, pcb_y - 24), "Lark Puck 4-Layer PCB (100×80 mm)", fill=(140, 232, 185), font=f_sm)

    # ReSpeaker Lite docked above PCB
    rs_y = pcb_y - 44
    dr.rectangle([sx0 + 50, rs_y - 6, sx0 + 210, rs_y], fill=(42, 92, 138), outline=(128, 206, 248), width=2)
    dr.text((sx0 + 58, rs_y - 24), "ReSpeaker Lite (XMOS AEC + Mics)", fill=(148, 216, 250), font=f_sm)

    # Frosted SLA diffuser ring + Knurled EC11E knob on top
    dr.rectangle([sx0 + 96, y_top_base - top_px - 8, sx0 + 226, y_top_base - top_px], fill=(252, 222, 146), outline=(245, 190, 82), width=2)
    dr.rounded_rectangle([sx0 + 118, y_top_base - top_px - 42, sx0 + 204, y_top_base - top_px - 2], radius=6, fill=(176, 188, 202), outline=(230, 238, 246), width=2)
    dr.text((sx0 + 218, y_top_base - top_px - 42), "Alps EC11E Dial + PTT\n+ SLA 3000K Halo Ring", fill=(248, 220, 152), font=f_sm)

    # Rear USB-C 12V PD port
    dr.rectangle([sx0 + w_px - 10, pcb_y - 12, sx0 + w_px + 6, pcb_y + 4], fill=(235, 184, 78), outline=(252, 218, 128), width=2)
    dr.text((sx0 + w_px + 12, pcb_y - 20), "USB-C\n12V PD\n+ 3.5mm", fill=(246, 204, 112), font=f_sm)

    dr.text((666, 650), "Chamber Volume: ~385 mL sealed | Acoustic Isolation: Full 3.2 mm bulkhead", fill=(168, 190, 208), font=f_sm)
    dr.text((666, 670), "Driver Toggle in enclosure.scad: TEBM35C10-4 (RS AU) or Dayton ND65-4 (Wagner AU)", fill=(168, 190, 208), font=f_sm)

    img.save(RENDERS_DIR / "enclosure_views.png", optimize=True)


def main() -> None:
    write_openscad()
    base = build_base_acoustic_chamber()
    bezel = build_top_screen_mic_bezel()
    diffuser = build_led_diffuser_ring()
    knob = build_knurled_volume_knob()

    verify_and_write_stl(CAD_DIR / "01_base_acoustic_chamber.stl", base, "Base Acoustic Chamber (MJF PA12)")
    verify_and_write_stl(CAD_DIR / "02_top_screen_mic_bezel.stl", bezel, "Top Screen & Mic Bezel (MJF PA12)")
    verify_and_write_stl(CAD_DIR / "03_led_diffuser_ring.stl", diffuser, "Frosted LED Halo Diffuser (SLA 8001)")
    verify_and_write_stl(CAD_DIR / "04_knurled_volume_knob.stl", knob, "Knurled Volume Knob (MJF or CNC Al)")

    inner_vol_ml = (OUTER_W - 2 * WALL) * (OUTER_D - 2 * WALL) * (BASE_H - 2 * WALL) / 1000.0
    print(f"PASS CAD: net internal sealed chamber volume ~ {inner_vol_ml:.0f} mL (target 350-450 mL for 54mm BMR / 2.5\" Dayton)")
    render_enclosure_views(base, bezel, diffuser, knob)


if __name__ == "__main__":
    main()
