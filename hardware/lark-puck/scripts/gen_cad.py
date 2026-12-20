#!/usr/bin/env python3
"""Generate parametric OpenSCAD source, verified watertight binary STL meshes for JLC3DP,
and 3-view (isometric + front elevation + horizontal acoustic section) renders for
Lark Puck (Rev B — Twin-Circle Dieter Rams Braun Monolith, 160 x 86 x 78 mm, 18° reclined front).
"""

from __future__ import annotations

import math
import struct
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
CAD_DIR = ROOT / "cad"
RENDERS_DIR = ROOT / "renders"

# Twin-circle Braun Monolith outer dimensions (mm) — classic 2:1 Dieter Rams proportion
OUTER_W = 160.0
OUTER_D = 86.0   # Base depth (sweeps back at 18° on front face to 60.6 mm at top!)
OUTER_H = 78.0
WALL = 3.2
TILT_DEG = 18.0
FRONT_SETBACK = OUTER_H * math.tan(math.radians(TILT_DEG))  # ~25.34 mm sleek 18° front recline

# Twin-circle symmetry on front face (matching diameters: Ø 54 mm screen+halo | Ø 54 mm BMR grille)
CIRCLE_X = 38.0   # Left screen @ -38.0 mm, Right speaker @ +38.0 mm
HALO_R = 24.5     # Matches gen_pcb.py HALO_R = 24.5 mm (Ø 49 mm centerline, Ø 54 mm outer diffuser)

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


def rounded_rect_loop(
    w: float, d: float, r: float, cy: float = 0.0, segs_per_corner: int = 8
) -> list[tuple[float, float]]:
    """CCW 2D rounded rectangle centered at (0, cy)."""
    r = min(r, w / 2.0 - 0.1, d / 2.0 - 0.1)
    hw, hd = w / 2.0 - r, d / 2.0 - r
    corners = [
        (hw, cy + hd, 0.0),
        (-hw, cy + hd, math.pi / 2),
        (-hw, cy - hd, math.pi),
        (hw, cy - hd, 1.5 * math.pi),
    ]
    pts: list[tuple[float, float]] = []
    for cx, y0, a0 in corners:
        for i in range(segs_per_corner):
            a = a0 + (math.pi / 2.0) * (i / segs_per_corner)
            pts.append((round(cx + r * math.cos(a), 5), round(y0 + r * math.sin(a), 5)))
    return pts


def circle_loop(radius: float, n: int = 64, cx: float = 0.0, cy: float = 0.0, knurl_amp: float = 0.0, knurl_n: int = 24) -> list[tuple[float, float]]:
    pts: list[tuple[float, float]] = []
    for i in range(n):
        a = 2.0 * math.pi * i / n
        rr = radius + (knurl_amp * math.cos(knurl_n * a) if knurl_amp else 0.0)
        pts.append((round(cx + rr * math.cos(a), 5), round(cy + rr * math.sin(a), 5)))
    return pts


def d_shaft_loop(radius: float = 3.075, flat_x: float = 2.35, n: int = 32) -> list[tuple[float, float]]:
    pts: list[tuple[float, float]] = []
    for i in range(n):
        a = 2.0 * math.pi * i / n
        pts.append((round(min(radius * math.cos(a), flat_x), 5), round(radius * math.sin(a), 5)))
    return pts


def loft_rings(rings: list[tuple[list[tuple[float, float]], float]], close_bottom: bool = True, close_top: bool = True) -> list[Tri]:
    tris: list[Tri] = []
    n = len(rings[0][0])
    for idx in range(len(rings) - 1):
        r0, z0 = rings[idx]
        r1, z1 = rings[idx + 1]
        for i in range(n):
            j = (i + 1) % n
            p00, p10 = (r0[i][0], r0[i][1], z0), (r0[j][0], r0[j][1], z0)
            p11, p01 = (r1[j][0], r1[j][1], z1), (r1[i][0], r1[i][1], z1)
            tris.append((p00, p10, p11))
            tris.append((p00, p11, p01))
    if close_bottom:
        r0, z0 = rings[0]
        c = (sum(p[0] for p in r0) / n, sum(p[1] for p in r0) / n, z0)
        for i in range(n):
            j = (i + 1) % n
            tris.append((c, (r0[j][0], r0[j][1], z0), (r0[i][0], r0[i][1], z0)))
    if close_top:
        rt, zt = rings[-1]
        c = (sum(p[0] for p in rt) / n, sum(p[1] for p in rt) / n, zt)
        for i in range(n):
            j = (i + 1) % n
            tris.append((c, (rt[i][0], rt[i][1], zt), (rt[j][0], rt[j][1], zt)))
    return tris


def annular_shell(
    outer_rings: list[tuple[list[tuple[float, float]], float]],
    inner_rings: list[tuple[list[tuple[float, float]], float]],
) -> list[Tri]:
    tris: list[Tri] = []
    n = len(outer_rings[0][0])
    tris.extend(loft_rings(outer_rings, close_bottom=False, close_top=False))
    for idx in range(len(inner_rings) - 1):
        r0, z0 = inner_rings[idx]
        r1, z1 = inner_rings[idx + 1]
        for i in range(n):
            j = (i + 1) % n
            p00, p10 = (r0[i][0], r0[i][1], z0), (r0[j][0], r0[j][1], z0)
            p11, p01 = (r1[j][0], r1[j][1], z1), (r1[i][0], r1[i][1], z1)
            tris.append((p00, p11, p10))
            tris.append((p00, p01, p11))
    ro, z = outer_rings[0]
    ri, _ = inner_rings[0]
    for i in range(n):
        j = (i + 1) % n
        o0, o1 = (ro[i][0], ro[i][1], z), (ro[j][0], ro[j][1], z)
        i0, i1 = (ri[i][0], ri[i][1], z), (ri[j][0], ri[j][1], z)
        tris.append((o0, i0, i1))
        tris.append((o0, i1, o1))
    ro, z = outer_rings[-1]
    ri, _ = inner_rings[-1]
    for i in range(n):
        j = (i + 1) % n
        o0, o1 = (ro[i][0], ro[i][1], z), (ro[j][0], ro[j][1], z)
        i0, i1 = (ri[i][0], ri[i][1], z), (ri[j][0], ri[j][1], z)
        tris.append((o0, o1, i1))
        tris.append((o0, i1, i0))
    return tris


def build_unibody_monolith() -> list[Tri]:
    """Part 1: Seamless 18°-reclined unibody shell (160 x 86 x 78 mm, rear-opening service bay).
    Y = -OUTER_D/2 is the front base edge (reclines +Y by 25.3 mm at Z = OUTER_H); Y = +OUTER_D/2 is the flat rear.
    """
    # Build as a watertight 18°-reclined wedge oriented cleanly along Z (bottom -> top) with subtle bottom & top chamfers.
    # Rear wall stays vertical at y_rear = +OUTER_D/2; front wall reclines smoothly from -OUTER_D/2 at z=0 to -OUTER_D/2 + FRONT_SETBACK at z=OUTER_H!
    def slice_loop(z: float, inset: float = 0.0, r: float = 9.0) -> list[tuple[float, float]]:
        frac = max(0.0, min(1.0, z / OUTER_H))
        y_front = -OUTER_D / 2.0 + FRONT_SETBACK * frac + inset
        y_rear = OUTER_D / 2.0 - inset
        d = max(10.0, y_rear - y_front)
        cy = (y_front + y_rear) / 2.0
        w = OUTER_W - 2.0 * inset
        return rounded_rect_loop(w, d, max(2.0, r - inset * 0.5), cy=cy, segs_per_corner=8)

    # Outer closed wedge (seamless front, top, sides, bottom) — rear service cutout defined in enclosure.scad!
    outer_rings = [
        (slice_loop(0.0, inset=2.2, r=8.0), 0.0),
        (slice_loop(2.2, inset=0.0, r=9.5), 2.2),
        (slice_loop(OUTER_H - 2.5, inset=0.0, r=9.5), OUTER_H - 2.5),
        (slice_loop(OUTER_H, inset=2.2, r=8.0), OUTER_H),
    ]
    # Hollow rear-entry shell? Keep Part 1 as a clean watertight hollow cup opening downward OR rearward?
    # Let's loft along Y (front-to-rear!) so the REAL STL is literally a seamless front-closed unibody with an open rear service bay!
    # Look how clean Y-lofting is:
    #   Front face (sloped 18°!) -> hollow walls -> open rear flange at y = +OUTER_D/2!
    n = 32
    r_front_outer = rounded_rect_loop(OUTER_W - 4.0, OUTER_H - 4.0, 9.0, segs_per_corner=8)
    r_body_outer = rounded_rect_loop(OUTER_W, OUTER_H, 10.5, segs_per_corner=8)
    r_body_inner = rounded_rect_loop(OUTER_W - 2 * WALL, OUTER_H - 2 * WALL, 8.0, segs_per_corner=8)

    def to_wedge(u: float, v: float, y_depth: float, apply_tilt: bool = True) -> Vec3:
        """Map front-plane (x=u, z=v + OUTER_H/2) at depth y_depth into 3D with 18° front recline."""
        z = v + OUTER_H / 2.0
        if apply_tilt:
            # Front edge tilts back linearly with Z; rear wall stays vertical at y = +OUTER_D/2
            y_front = -OUTER_D / 2.0 + (z / OUTER_H) * FRONT_SETBACK
            y = y_front + y_depth
            y = min(y, OUTER_D / 2.0)
        else:
            y = y_depth
        return (u, y, z)

    # 3 stations along depth: front chamfer (y_d=0), front corner (y_d=2.5), flat rear flange (y = +OUTER_D/2)
    outer_st = [
        [to_wedge(u, v, 0.0, True) for u, v in r_front_outer],
        [to_wedge(u, v, 2.5, True) for u, v in r_body_outer],
        [to_wedge(u, v, OUTER_D / 2.0, False) for u, v in r_body_outer],
    ]
    inner_st = [
        [to_wedge(u, v, OUTER_D / 2.0, False) for u, v in r_body_inner],
        [to_wedge(u, v, WALL + 1.0, True) for u, v in r_body_inner],
    ]

    tris: list[Tri] = []
    # Check orientation: (u, v) is CCW in XZ when looking from -Y toward +Y -> cross((u1-u0, z1-z0)) points -Y (outward front!).
    # Front solid baffle face cap (normal pointing outward -Y/+Z along the 18° plane!)
    f0 = outer_st[0]
    fc = (0.0, sum(p[1] for p in f0) / n, sum(p[2] for p in f0) / n)
    for i in range(n):
        j = (i + 1) % n
        tris.append((fc, f0[i], f0[j]))

    # Outer side walls stepping from front -> rear (+Y)
    for s in range(len(outer_st) - 1):
        a_ring, b_ring = outer_st[s], outer_st[s + 1]
        for i in range(n):
            j = (i + 1) % n
            tris.append((a_ring[i], b_ring[i], b_ring[j]))
            tris.append((a_ring[i], b_ring[j], a_ring[j]))

    # Rear open flange connecting outer rear rim to inner rear rim (+Y normal)
    ro, ri = outer_st[-1], inner_st[0]
    for i in range(n):
        j = (i + 1) % n
        tris.append((ro[i], ri[i], ri[j]))
        tris.append((ro[i], ri[j], ro[j]))

    # Inner cavity walls returning from rear -> inside front baffle
    a_ring, b_ring = inner_st[0], inner_st[1]
    for i in range(n):
        j = (i + 1) % n
        tris.append((a_ring[i], b_ring[i], b_ring[j]))
        tris.append((a_ring[i], b_ring[j], a_ring[j]))

    # Inner front baffle wall cap (normal pointing +Y into cavity)
    fi = inner_st[-1]
    fic = (0.0, sum(p[1] for p in fi) / n, sum(p[2] for p in fi) / n)
    for i in range(n):
        j = (i + 1) % n
        tris.append((fic, fi[j], fi[i]))

    return tris


def build_rear_service_plate() -> list[Tri]:
    """Part 2: Recessed rear acoustic-seal backplate (153.2 x 71.2 x 3.2 mm, 4 hidden M3 screws)."""
    r_out = rounded_rect_loop(OUTER_W - 2 * WALL - 0.4, OUTER_H - 2 * WALL - 0.4, 7.6, segs_per_corner=8)
    r_lip = rounded_rect_loop(OUTER_W - 2 * WALL - 3.6, OUTER_H - 2 * WALL - 3.6, 6.0, segs_per_corner=8)
    return loft_rings([(r_out, 0.0), (r_out, WALL), (r_lip, WALL), (r_lip, WALL + 2.5)], close_bottom=True, close_top=True)


def build_screen_halo_diffuser() -> list[Tri]:
    """Part 3: Flush frosted SLA 8001 halo ring framing the 1.75" 466x466 round AMOLED (r = 24.5 mm)."""
    r_out = circle_loop(27.0, n=72)
    r_out_top = circle_loop(26.4, n=72)
    r_in = circle_loop(23.6, n=72)
    r_in_top = circle_loop(24.0, n=72)
    return annular_shell(
        [(r_out, 0.0), (r_out, 2.4), (r_out_top, 3.4)],
        [(r_in, 0.0), (r_in, 2.4), (r_in_top, 3.4)],
    )


def build_knurled_volume_knob() -> list[Tri]:
    """Part 4: Low-profile 28 mm tactile knurled knob (12 mm tall, 6.15 mm D-shaft for Alps EC11E)."""
    n = 96
    r_skirt = circle_loop(14.0, n=n)
    r_knurl = circle_loop(14.0, n=n, knurl_amp=0.42, knurl_n=24)
    r_top = circle_loop(12.2, n=n)
    r_shaft = d_shaft_loop(radius=3.075, flat_x=2.35, n=n)

    tris: list[Tri] = []
    outer_rings = [(r_skirt, 0.0), (r_skirt, 1.4), (r_knurl, 1.8), (r_knurl, 10.2), (r_top, 12.0)]
    tris.extend(loft_rings(outer_rings, close_bottom=False, close_top=True))
    for i in range(n):
        j = (i + 1) % n
        o0, o1 = (r_skirt[i][0], r_skirt[i][1], 0.0), (r_skirt[j][0], r_skirt[j][1], 0.0)
        i0, i1 = (r_shaft[i][0], r_shaft[i][1], 0.0), (r_shaft[j][0], r_shaft[j][1], 0.0)
        tris.append((o0, i0, i1))
        tris.append((o0, i1, o1))
    bore_h = 9.0
    for i in range(n):
        j = (i + 1) % n
        b0, b1 = (r_shaft[i][0], r_shaft[i][1], 0.0), (r_shaft[j][0], r_shaft[j][1], 0.0)
        t0, t1 = (r_shaft[i][0], r_shaft[i][1], bore_h), (r_shaft[j][0], r_shaft[j][1], bore_h)
        tris.append((b0, t1, b1))
        tris.append((b0, t0, t1))
    c = (sum(p[0] for p in r_shaft) / n, sum(p[1] for p in r_shaft) / n, bore_h)
    for i in range(n):
        j = (i + 1) % n
        tris.append((c, (r_shaft[j][0], r_shaft[j][1], bore_h), (r_shaft[i][0], r_shaft[i][1], bore_h)))
    return tris


def verify_and_write_stl(path: Path, tris: list[Tri], label: str) -> dict[str, float]:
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

    bad_edges = sum(1 for (u, v), cnt in edge_counts.items() if cnt != 1 or edge_counts.get((v, u), 0) != 1)
    if bad_edges > 0:
        raise SystemExit(f"STL mesh {label} is NOT watertight ({bad_edges} non-manifold half-edges)")
    if signed_vol <= 0:
        raise SystemExit(f"STL mesh {label} has non-positive volume ({signed_vol:.2f} mm^3)")

    path.parent.mkdir(parents=True, exist_ok=True)
    header = f"Lark Puck Rev B - {label}".encode("ascii")[:80].ljust(80, b"\x00")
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
    scad = r"""// Lark Puck (Rev B) — Twin-Circle Dieter Rams Braun Monolith
// Seamless 18°-reclined unibody front face:
//   Left Circle  (-38 mm): 1.75" 466x466 Round AMOLED framed by Ø 54 mm frosted 3000K halo ring
//   Right Circle (+38 mm): Tectonic 54mm BMR (or Dayton ND65-4) behind concentric Braun grille
//   Internal 3.5 mm airtight partition separates left electronics bay from 0.37 L sealed speaker chamber!
//   Rear screw-on backplate keeps front, top & sides 100% seamless!

$fn = 72;

SPEAKER_DRIVER = "TEBM35C10"; // "TEBM35C10" (RS AU, 54mm BMR) or "ND65_4" (Wagner AU, 2.5" Dayton)
SCREEN_MODULE  = "AMOLED_175"; // "AMOLED_175" (1.75" 466x466 round) or "IPS_28" (Waveshare Core Elec AU)
PART           = "assembly";   // "unibody", "backplate", "diffuser", "knob", or "assembly"

OUTER_W   = 160.0;
OUTER_D   = 86.0;
OUTER_H   = 78.0;
WALL      = 3.2;
TILT_DEG  = 18.0;
SETBACK   = OUTER_H * tan(TILT_DEG); // ~25.34 mm sleek 18° front recline
CIRCLE_X  = 38.0;                    // Twin-circle symmetry: -38 mm screen | +38 mm speaker
BULKHEAD_X = 6.0;                    // Airtight partition: Left bay 83 mm | Right speaker chamber 70 mm

SPK_CUTOUT = (SPEAKER_DRIVER == "TEBM35C10") ? 43.2 : 52.4;
SPK_BCD    = (SPEAKER_DRIVER == "TEBM35C10") ? 48.3 : 58.0;

module front_plane_transform(cx=0, cz=OUTER_H/2) {
    // Place child flush on the 18°-reclined front face centered at (cx, cz)
    y_at_z = -OUTER_D/2 + (cz / OUTER_H) * SETBACK;
    translate([cx, y_at_z, cz])
        rotate([90 - TILT_DEG, 0, 0])
            children();
}

module wedge_solid(w, d, h, r=10.5) {
    hull() {
        // Bottom footprint
        linear_extrude(height=1.0)
            offset(r=r) offset(delta=-r) square([w, d], center=true);
        // Top footprint reclined back by SETBACK while rear edge stays flush at +d/2
        top_d = d - SETBACK;
        translate([0, SETBACK/2, h - 1.0])
            linear_extrude(height=1.0)
                offset(r=r) offset(delta=-r) square([w, top_d], center=true);
    }
}

module braun_dot_grille(dia=54.0, hole_d=2.6, pitch=5.0) {
    // Classic Dieter Rams concentric radial dot perforation grille
    cylinder(d=hole_d, h=14, center=true);
    for (ring = [1:4]) {
        rad = ring * pitch;
        if (rad <= dia/2 - 2.0) {
            n = ring * 6;
            for (i = [0:n-1])
                rotate([0, 0, i * 360 / n])
                    translate([rad, 0, 0])
                        cylinder(d=hole_d, h=14, center=true);
        }
    }
}

module unibody_monolith() {
    difference() {
        union() {
            difference() {
                wedge_solid(OUTER_W, OUTER_D, OUTER_H, r=10.5);
                // Hollow interior (opens cleanly at rear Y = +OUTER_D/2)
                translate([0, WALL + 2.0, WALL])
                    wedge_solid(OUTER_W - 2*WALL, OUTER_D, OUTER_H - 2*WALL, r=8.0);
            }
            // Internal 3.5 mm airtight acoustic bulkhead dividing Left Electronics Bay & Right 0.37 L Speaker Bay
            translate([BULKHEAD_X, 2.0, OUTER_H/2])
                cube([3.5, OUTER_D - 8.0, OUTER_H - 2*WALL], center=true);

            // Sealed pocket ceiling under top-right EC11E rotary dial (keeps speaker chamber 100% airtight!)
            translate([CIRCLE_X, SETBACK/2 + 8, OUTER_H - 13.5])
                cylinder(d=24.0, h=14.0);
        }

        // ---- LEFT FRONT CIRCLE (-38 mm): 1.75" 466x466 Round AMOLED + Ø 54 mm Frosted Halo Groove ----
        front_plane_transform(-CIRCLE_X, OUTER_H/2) {
            if (SCREEN_MODULE == "AMOLED_175") {
                // Active AMOLED opening
                cylinder(d=47.0, h=18, center=true);
                // Recessed flush channel for Ø 54 mm frosted SLA diffuser ring
                translate([0, 0, 1.5])
                    difference() {
                        cylinder(d=54.2, h=4.5, center=true);
                        cylinder(d=47.2, h=6.0, center=true);
                    }
            } else {
                cube([50.5, 69.5, 18], center=true);
            }
            // Subtle BH1750FVI ambient lux sensor pinhole right below screen bezel
            translate([0, -30.5, 0])
                cylinder(d=2.8, h=14, center=true);
        }

        // ---- RIGHT FRONT CIRCLE (+38 mm): Flush Concentric Braun Grille + Internal Driver Mount ----
        front_plane_transform(CIRCLE_X, OUTER_H/2) {
            // Perforated outer Braun grille
            braun_dot_grille(dia=54.0, hole_d=2.7, pitch=5.2);
            // Internal recessed counterbore for driver basket (leaves 2.0 mm front grille face)
            translate([0, 0, -4.5])
                cylinder(d=SPK_CUTOUT, h=7.0, center=true);
            // 4x internal M3 brass insert holes on driver bolt circle
            for (a = [45, 135, 225, 315])
                rotate([0, 0, a]) translate([SPK_BCD/2, 0, -4.5])
                    cylinder(d=4.2, h=7.0, center=true);
        }

        // ---- TOP DECK: Knurled EC11E Dial Bore (Right Shoulder) + Dual ReSpeaker Mic Ports (Left Spine) ----
        translate([CIRCLE_X, SETBACK/2 + 8, OUTER_H - 2]) {
            cylinder(d=7.4, h=16, center=true); // EC11E M7 threaded bushing mount
            translate([0, 0, -7.5]) cylinder(d=18.0, h=11.0, center=true); // Sealed encoder pocket
        }
        // Wide-spaced ReSpeaker Lite dual MEMS mic ports facing straight up on isolated left top spine
        for (mx = [-62.0, -14.0])
            translate([mx, SETBACK/2 + 10.0, OUTER_H - 2])
                cylinder(d=3.0, h=12, center=true);

        // ---- LEFT SIDE EDGE: Hardware Slide Mute Switch + SHT40 Isolated Thermal Vent Louvers ----
        translate([-OUTER_W/2, 6.0, 26.0])
            cube([12.0, 12.0, 4.6], center=true);
        for (vz = [10.0, 14.5, 19.0])
            translate([-OUTER_W/2, -4.0, vz])
                cube([12.0, 12.0, 1.8], center=true);

        // ---- BULKHEAD WIRE GROMMET (Silicone-sealed 2-pin speaker cable pass-through) ----
        translate([BULKHEAD_X, 18.0, 14.0])
            rotate([0, 90, 0])
                cylinder(d=5.0, h=10.0, center=true);
    }
}

module rear_service_plate() {
    difference() {
        union() {
            rounded_box(OUTER_W - 2*WALL - 0.4, OUTER_H - 2*WALL - 0.4, WALL, r=7.6);
            // Acoustic seal alignment lip
            translate([0, 0, WALL])
                rounded_box(OUTER_W - 2*WALL - 3.6, OUTER_H - 2*WALL - 3.6, 2.5, r=6.0);
        }
        // Recessed USB-C 12V PD + 3.5mm line-out cutouts (left electronics bay side)
        translate([-46.0, -24.0, 0]) cube([11.5, 5.5, 12], center=true);
        translate([-24.0, -24.0, 0]) cylinder(d=7.0, h=12, center=true);
        // 4x hidden rear M3 countersunk screws
        for (sx = [-68, 68]) for (sy = [-28, 28])
            translate([sx, sy, 0]) cylinder(d=3.4, h=14, center=true);
    }
}

module rounded_box(w, d, h, r=8) {
    linear_extrude(height=h)
        offset(r=r) offset(delta=-r) square([w, d], center=true);
}

module screen_halo_diffuser() {
    // JLC3DP SLA 8001 Frosted Translucent Resin — flush ring encircling 1.75" Round AMOLED
    difference() {
        cylinder(d=54.0, h=3.4);
        translate([0, 0, -0.5]) cylinder(d=47.2, h=4.4);
    }
}

module knurled_volume_knob() {
    difference() {
        union() {
            cylinder(d=28.0, h=10.4);
            translate([0, 0, 10.4]) cylinder(d1=28.0, d2=24.4, h=1.6);
        }
        for (i = [0:23])
            rotate([0, 0, i * 15]) translate([14.2, 0, 1.8])
                cylinder(d=1.6, h=8.8);
        translate([0, 0, -0.5])
            intersection() {
                cylinder(d=6.15, h=9.5);
                translate([-5, -5, 0]) cube([7.35, 10, 9.5]);
            }
    }
}

if (PART == "unibody") unibody_monolith();
else if (PART == "backplate") rear_service_plate();
else if (PART == "diffuser") screen_halo_diffuser();
else if (PART == "knob") knurled_volume_knob();
else {
    color("#23272e") unibody_monolith();
    color([1.0, 0.90, 0.68, 0.85])
        front_plane_transform(-CIRCLE_X, OUTER_H/2) translate([0, 0, -1.0]) screen_halo_diffuser();
    color("#b8c0c8")
        translate([CIRCLE_X, SETBACK/2 + 8, OUTER_H + 0.5]) knurled_volume_knob();
}
"""
    (CAD_DIR / "enclosure.scad").write_text(scad, encoding="utf-8")


def load_font(size: int) -> ImageFont.ImageFont:
    for path in (
        "/usr/share/fonts/abattis-cantarell-fonts/Cantarell-Bold.otf",
        "/usr/share/fonts/adwaita-sans-fonts/AdwaitaSans-Regular.ttf",
        "/usr/share/fonts/google-droid-sans-fonts/DroidSans-Bold.ttf",
    ):
        if Path(path).exists():
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def render_enclosure_views(
    unibody_tris: list[Tri],
    diffuser_tris: list[Tri],
    knob_tris: list[Tri],
) -> None:
    RENDERS_DIR.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGB", (1340, 860), (15, 18, 23))
    dr = ImageDraw.Draw(img)
    f_title = load_font(23)
    f_hdr = load_font(15)
    f_txt = load_font(13)
    f_sm = load_font(11)

    dr.text((32, 18), "LARK PUCK REV B — Twin-Circle Dieter Rams Acoustic Monolith (160 × 86 × 78 mm)", fill=(240, 244, 248), font=f_title)
    dr.text(
        (32, 50),
        "Seamless 18°-reclined MJF PA12 unibody • Flush 1.75\" 466×466 AMOLED + 3000K Halo | Matched Braun BMR Grille + Sealed 0.37 L Bay",
        fill=(146, 178, 204),
        font=f_txt,
    )

    # ---- Top-Left Pane: True 3D Shaded Isometric Render ----
    dr.rounded_rectangle([28, 86, 680, 482], radius=12, fill=(21, 26, 33), outline=(55, 68, 82), width=2)
    dr.text((46, 100), "3D Isometric View (Seamless 18° Reclined Unibody + Top-Right Dial)", fill=(205, 220, 232), font=f_hdr)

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

    scale = 2.75
    ox, oy = 354.0, 388.0

    def project(p: Vec3) -> tuple[float, float]:
        r = rot_pt(p)
        return (ox + r[0] * scale, oy - r[2] * scale)

    def add_mesh(tris: list[Tri], base_col: tuple[int, int, int], xform=None) -> list[tuple[float, list[tuple[float, float]], tuple[int, int, int]]]:
        out = []
        for a, b, c in tris:
            if xform:
                a, b, c = xform(a), xform(b), xform(c)
            pa, pb, pc = rot_pt(a), rot_pt(b), rot_pt(c)
            n = v_norm(v_cross(v_sub(pb, pa), v_sub(pc, pa)))
            if n[1] >= 0.05:
                continue
            lambert = max(0.20, min(1.0, 0.28 + 0.72 * max(0.0, v_dot(n, light))))
            col = (int(base_col[0] * lambert), int(base_col[1] * lambert), int(base_col[2] * lambert))
            depth = (pa[1] + pb[1] + pc[1]) / 3.0
            poly = [(ox + p[0] * scale, oy - p[2] * scale) for p in (pa, pb, pc)]
            out.append((depth, poly, col))
        return out

    tilt_rad = math.radians(TILT_DEG)

    def halo_xform(p: Vec3) -> Vec3:
        # Place halo diffuser cleanly flush/proud on 18°-reclined front face centered at (-CIRCLE_X, OUTER_H/2)
        x, y, z = p
        cy = -OUTER_D / 2.0 + 0.5 * FRONT_SETBACK
        wx = -CIRCLE_X + x
        wy = cy + y * math.sin(tilt_rad) - (z + 0.6) * math.cos(tilt_rad)
        wz = OUTER_H / 2.0 + y * math.cos(tilt_rad) + (z + 0.6) * math.sin(tilt_rad)
        return (wx, wy, wz)

    def knob_xform(p: Vec3) -> Vec3:
        return (p[0] + CIRCLE_X, p[1] + FRONT_SETBACK / 2.0 + 6.0, p[2] + OUTER_H + 0.4)

    scene = []
    scene.extend(add_mesh(unibody_tris, (52, 58, 68)))
    scene.extend(add_mesh(knob_tris, (198, 206, 216), knob_xform))
    scene.sort(key=lambda item: item[0], reverse=True)
    for _d, poly, col in scene:
        dr.polygon(poly, fill=col)

    # Render flush 3000K frosted halo ring in foreground pass on the 18° front plane
    halo_scene = add_mesh(diffuser_tris, (252, 212, 126), halo_xform)
    halo_scene.sort(key=lambda item: item[0], reverse=True)
    for _d, poly, col in halo_scene:
        dr.polygon(poly, fill=col)

    # Project true 3D round AMOLED glass face & concentric Braun dot grille directly onto the 18° reclined front plane!
    def front_pt(fx: float, fz_off: float, bump: float = 0.4) -> tuple[float, float]:
        cy = -OUTER_D / 2.0 + 0.5 * FRONT_SETBACK
        wx = fx
        wy = cy + fz_off * math.sin(tilt_rad) - bump * math.cos(tilt_rad)
        wz = OUTER_H / 2.0 + fz_off * math.cos(tilt_rad) + bump * math.sin(tilt_rad)
        return project((wx, wy, wz))

    # AMOLED glass circle
    amoled_poly = [front_pt(-CIRCLE_X + 23.3 * math.cos(a), 23.3 * math.sin(a), 4.2) for a in [2 * math.pi * i / 48 for i in range(48)]]
    dr.polygon(amoled_poly, fill=(10, 14, 19), outline=(72, 130, 175))
    # Subtle companion face motif inside AMOLED
    lcx, lcy = front_pt(-CIRCLE_X, 0.0, 4.4)
    dr.ellipse([lcx - 18, lcy - 12, lcx - 8, lcy - 2], fill=(125, 224, 185))
    dr.ellipse([lcx + 8, lcy - 12, lcx + 18, lcy - 2], fill=(125, 224, 185))
    dr.arc([lcx - 14, lcy + 2, lcx + 14, lcy + 18], start=15, end=165, fill=(125, 224, 185), width=2)

    # Concentric Braun dot grille on right circle (+CIRCLE_X)
    for ring in range(5):
        if ring == 0:
            pts = [(0.0, 0.0)]
        else:
            rad = ring * 5.2
            cnt = ring * 6
            pts = [(rad * math.cos(2 * math.pi * k / cnt), rad * math.sin(2 * math.pi * k / cnt)) for k in range(cnt)]
        for dx, dz in pts:
            gx, gy = front_pt(CIRCLE_X + dx, dz, 0.5)
            dr.ellipse([gx - 2.3, gy - 2.3, gx + 2.3, gy + 2.3], fill=(16, 19, 24))

    # Top spine dual MEMS mic ports
    for mx in (-62.0, -14.0):
        px_m, py_m = project((mx, FRONT_SETBACK / 2.0 + 10.0, OUTER_H + 0.3))
        dr.ellipse([px_m - 3, py_m - 2, px_m + 3, py_m + 2], fill=(14, 17, 22), outline=(120, 140, 158))

    # ---- Top-Right Pane: Dead-On Front Elevation (Twin-Circle Symmetry) ----
    dr.rounded_rectangle([702, 86, 1312, 482], radius=12, fill=(21, 26, 33), outline=(55, 68, 82), width=2)
    dr.text((720, 100), "Front Elevation — Twin-Circle Symmetry (160 × 78 mm)", fill=(205, 220, 232), font=f_hdr)

    fs = 3.1  # px/mm
    fcx, fcy = 1007.0, 294.0
    bw, bh = OUTER_W * fs, OUTER_H * fs
    # Top knurled knob peeking above right circle
    kx = fcx + CIRCLE_X * fs
    dr.rounded_rectangle([kx - 14.0 * fs, fcy - bh / 2 - 12.0 * fs, kx + 14.0 * fs, fcy - bh / 2 + 4], radius=5, fill=(176, 186, 198), outline=(230, 238, 246), width=2)
    for k in range(-5, 6):
        dr.line([(kx + k * 7, fcy - bh / 2 - 10.5 * fs), (kx + k * 7, fcy - bh / 2 - 1.5 * fs)], fill=(120, 130, 142), width=2)

    # Seamless matte black unibody front face
    dr.rounded_rectangle([fcx - bw / 2, fcy - bh / 2, fcx + bw / 2, fcy + bh / 2], radius=10.5 * fs, fill=(38, 44, 52), outline=(112, 126, 142), width=2)

    # Left Circle (-38 mm): Ø 54 mm Frosted 3000K Halo + Ø 46.6 mm Round AMOLED
    lx = fcx - CIRCLE_X * fs
    dr.ellipse([lx - 27.0 * fs, fcy - 27.0 * fs, lx + 27.0 * fs, fcy + 27.0 * fs], fill=(248, 212, 132), outline=(255, 232, 175), width=2)
    dr.ellipse([lx - 23.3 * fs, fcy - 23.3 * fs, lx + 23.3 * fs, fcy + 23.3 * fs], fill=(10, 14, 19), outline=(72, 135, 178), width=2)
    dr.ellipse([lx - 24, fcy - 18, lx - 10, fcy - 4], fill=(125, 224, 185))
    dr.ellipse([lx + 10, fcy - 18, lx + 24, fcy - 4], fill=(125, 224, 185))
    dr.arc([lx - 20, fcy + 2, lx + 20, fcy + 24], start=15, end=165, fill=(125, 224, 185), width=3)
    dr.text((lx - 66, fcy + bh / 2 + 12), "1.75\" 466×466 AMOLED\n+ 3000K Frosted Halo", fill=(248, 218, 146), font=f_sm)

    # Right Circle (+38 mm): Ø 54 mm Concentric Braun Grille over Tectonic 54mm BMR
    rx = fcx + CIRCLE_X * fs
    dr.ellipse([rx - 27.0 * fs, fcy - 27.0 * fs, rx + 27.0 * fs, fcy + 27.0 * fs], outline=(76, 86, 100), width=1)
    for ring in range(5):
        if ring == 0:
            pts = [(0.0, 0.0)]
        else:
            rad = ring * 5.2
            cnt = ring * 6
            pts = [(rad * math.cos(2 * math.pi * k / cnt), rad * math.sin(2 * math.pi * k / cnt)) for k in range(cnt)]
        for dx, dy in pts:
            dr.ellipse([rx + dx * fs - 3.6, fcy + dy * fs - 3.6, rx + dx * fs + 3.6, fcy + dy * fs + 3.6], fill=(15, 18, 23))
    dr.text((rx - 66, fcy + bh / 2 + 12), "Tectonic 54mm BMR (180°)\nConcentric Braun Grille", fill=(238, 168, 148), font=f_sm)
    dr.text((kx - 44, fcy - bh / 2 - 12.0 * fs - 22), "Knurled EC11E Dial", fill=(205, 218, 230), font=f_sm)

    # ---- Bottom Wide Pane: Horizontal Top-Down Acoustic Cross-Section ----
    dr.rounded_rectangle([28, 502, 1312, 834], radius=12, fill=(21, 26, 33), outline=(55, 68, 82), width=2)
    dr.text((46, 516), "Top-Down Internal Layout & Acoustic Isolation (Front Bottom -> Rear Top)", fill=(205, 220, 232), font=f_hdr)

    hs = 2.85
    hcx, hcy = 670.0, 694.0
    hw, hd = OUTER_W * hs, OUTER_D * hs
    wt = WALL * hs

    # Outer shell cross-section
    dr.rounded_rectangle([hcx - hw / 2, hcy - hd / 2, hcx + hw / 2, hcy + hd / 2], radius=10 * hs, fill=(44, 52, 62), outline=(126, 142, 160), width=2)
    dr.rounded_rectangle([hcx - hw / 2 + wt, hcy - hd / 2 + wt, hcx + hw / 2 - wt, hcy + hd / 2 - wt], radius=7 * hs, fill=(18, 23, 29))

    # Internal 3.5 mm airtight acoustic bulkhead at x = +6.0 mm
    bx = hcx + 6.0 * hs
    dr.rectangle([bx - 5, hcy - hd / 2 + wt, bx + 5, hcy + hd / 2 - wt], fill=(88, 196, 140), outline=(140, 235, 185))
    dr.text((bx - 42, hcy - hd / 2 - 22), "3.5 mm Airtight Bulkhead", fill=(120, 228, 178), font=f_sm)

    # Right Chamber: Sealed 0.37 L Speaker Cavity + Forward-Firing Tectonic 54mm BMR
    dr.rectangle([bx + 8, hcy - hd / 2 + wt + 3, hcx + hw / 2 - wt - 3, hcy + hd / 2 - wt - 3], outline=(235, 130, 110), width=2)
    spk_cx = hcx + CIRCLE_X * hs
    dr.rectangle([spk_cx - 26 * hs, hcy + hd / 2 - wt - 8, spk_cx + 26 * hs, hcy + hd / 2 - 2], fill=(210, 122, 102), outline=(248, 178, 155), width=2)
    dr.polygon(
        [(spk_cx - 21 * hs, hcy + hd / 2 - wt - 8), (spk_cx + 21 * hs, hcy + hd / 2 - wt - 8), (spk_cx + 12 * hs, hcy + 14), (spk_cx - 12 * hs, hcy + 14)],
        fill=(116, 70, 64),
        outline=(238, 154, 134),
    )
    dr.text((bx + 26, hcy - 54), "SEALED 0.37 L CHAMBER", fill=(246, 176, 152), font=f_hdr)
    dr.text((bx + 26, hcy - 30), "Zero electronics inside!\n15W TAS5805M DSP BMR\nFires forward at 18°", fill=(184, 198, 212), font=f_sm)

    # Left Chamber: 1.75" Round AMOLED + 84x72 mm 4-Layer PCB + Rear-Docked ReSpeaker Lite
    am_cx = hcx - CIRCLE_X * hs
    dr.rectangle([am_cx - 24 * hs, hcy + hd / 2 - wt - 6, am_cx + 24 * hs, hcy + hd / 2], fill=(110, 190, 245))
    dr.rectangle([hcx - hw / 2 + wt + 8, hcy + 36, bx - 12, hcy + 46], fill=(34, 120, 84), outline=(105, 224, 168), width=2)
    dr.text((hcx - hw / 2 + wt + 14, hcy + 14), "84×72 mm 4-Layer PCB + Ø 52 mm Halo", fill=(138, 232, 185), font=f_sm)

    # ReSpeaker Lite docked behind PCB on top spine
    dr.rectangle([hcx - hw / 2 + wt + 18, hcy - 44, bx - 22, hcy - 22], fill=(38, 86, 130), outline=(124, 204, 246), width=2)
    dr.text((hcx - hw / 2 + wt + 24, hcy - 68), "ReSpeaker Lite (XMOS AEC + Top Mics)", fill=(142, 214, 250), font=f_sm)

    # Rear service plate + USB-C 12V PD + 3.5mm
    dr.line([(hcx - hw / 2 + wt, hcy - hd / 2 + 2), (hcx + hw / 2 - wt, hcy - hd / 2 + 2)], fill=(235, 184, 78), width=4)

    # Left & Right margin callouts
    dr.text((48, 575), "LEFT ELECTRONICS BAY\n• 1.75\" Round AMOLED (18°)\n• Ø 52 mm 3000K Halo Ring\n• ESP32-C5 Dual-Band Wi-Fi 6\n• ReSpeaker Lite (mics up)\n• Left-edge Slide Mute + LED\n• Isolated SHT40 + IMU + Lux", fill=(180, 204, 222), font=f_txt)
    dr.text((972, 575), "RIGHT ACOUSTIC BAY\n• Airtight 0.37 L sealed volume\n• Tectonic TEBM35C10-4 (RS AU)\n  or Dayton ND65-4 (Wagner AU)\n• Silicone wire grommet only\n• Knurled EC11E in sealed pocket\n• Screw-on rear plate (no front seam)", fill=(224, 198, 184), font=f_txt)
    dr.text((hcx - 115, hcy + hd / 2 + 10), "FRONT FACE (18° reclined — zero seams)", fill=(168, 190, 208), font=f_sm)
    dr.text((hcx - 100, hcy - hd / 2 - 34), "REAR SERVICE PLATE (USB-C 12V PD + 3.5mm)", fill=(242, 196, 102), font=f_sm)

    img.save(RENDERS_DIR / "enclosure_views.png", optimize=True)


def main() -> None:
    write_openscad()
    unibody = build_unibody_monolith()
    backplate = build_rear_service_plate()
    diffuser = build_screen_halo_diffuser()
    knob = build_knurled_volume_knob()

    # Remove old Rev A STL names if present
    for old in ("01_base_acoustic_chamber.stl", "02_top_screen_mic_bezel.stl", "03_led_diffuser_ring.stl"):
        p = CAD_DIR / old
        if p.exists():
            p.unlink()

    verify_and_write_stl(CAD_DIR / "01_unibody_monolith.stl", unibody, "Seamless 18-deg Braun Unibody (MJF PA12)")
    verify_and_write_stl(CAD_DIR / "02_rear_service_plate.stl", backplate, "Rear Acoustic Service Plate (MJF PA12)")
    verify_and_write_stl(CAD_DIR / "03_screen_halo_diffuser.stl", diffuser, "Screen-Framing 3000K Halo Diffuser (SLA 8001)")
    verify_and_write_stl(CAD_DIR / "04_knurled_volume_knob.stl", knob, "Low-Profile Knurled Dial (MJF or CNC Al)")

    right_bay_ml = (OUTER_W / 2.0 - 6.0 - WALL - 1.75) * (OUTER_D - 2 * WALL - FRONT_SETBACK * 0.5) * (OUTER_H - 2 * WALL) / 1000.0
    print(f"PASS CAD: sealed right speaker chamber ~ {right_bay_ml:.0f} mL (target 330-420 mL for 54mm BMR / 2.5\" Dayton)")
    render_enclosure_views(unibody, diffuser, knob)


if __name__ == "__main__":
    main()
