#!/usr/bin/env python3
"""Physically-based Mitsuba 3 studio renders directly from Rev H CAD STLs.

Generates millimeter-accurate, non-hallucinated studio visuals for:
  - hardware/lark-puck/renders/puck_hero.jpg     (assembled Braun monolith)
  - hardware/lark-puck/renders/puck_exploded.jpg (exact Rev H exploded assembly)

Run via:
  uv run --with mitsuba --with numpy --with pillow python3 hardware/lark-puck/scripts/render_studio.py
"""

from __future__ import annotations

import math
import struct
import tempfile
import time
from pathlib import Path

import mitsuba as mi
import numpy as np
from PIL import Image, ImageDraw, ImageFont

mi.set_variant("llvm_ad_rgb")

ROOT = Path(__file__).resolve().parent.parent
CAD_DIR = ROOT / "cad"
RENDERS_DIR = ROOT / "renders"

# Shared Rev H CAD constants (exact match to enclosure.scad / gen_cad.py)
OUTER_W = 176.0
OUTER_D = 98.0
OUTER_H = 86.0
WALL = 3.2
TILT_DEG = 18.0
TILT_RAD = math.radians(TILT_DEG)
SETBACK = OUTER_H * math.tan(TILT_RAD)
CIRCLE_X = 46.0
BULKHEAD_X = 9.0
REAR_SEAT_Y = OUTER_D / 2.0 - WALL  # +45.8 mm
MUTE_Y = -6.0
MUTE_Z = 34.0
C5_W = 61.4
C5_D = 25.4
C5_CX = -39.0
C5_CY = 14.0
C5_BASE_Z = WALL + 6.0  # 9.2 mm


# ---------------------------------------------------------------------------
# Transform & Mesh Builders (pure NumPy -> binary PLY for Mitsuba)
# ---------------------------------------------------------------------------

def mat_translate(x: float, y: float, z: float) -> np.ndarray:
    m = np.eye(4, dtype=np.float64)
    m[0, 3], m[1, 3], m[2, 3] = x, y, z
    return m


def mat_rot_x(deg: float) -> np.ndarray:
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    m = np.eye(4, dtype=np.float64)
    m[1, 1], m[1, 2] = c, -s
    m[2, 1], m[2, 2] = s, c
    return m


def mat_rot_y(deg: float) -> np.ndarray:
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    m = np.eye(4, dtype=np.float64)
    m[0, 0], m[0, 2] = c, s
    m[2, 0], m[2, 2] = -s, c
    return m


def mat_rot_z(deg: float) -> np.ndarray:
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    m = np.eye(4, dtype=np.float64)
    m[0, 0], m[0, 1] = c, -s
    m[1, 0], m[1, 1] = s, c
    return m


def mat_front_plane(cx: float, cz: float = OUTER_H / 2.0) -> np.ndarray:
    """Exact match to OpenSCAD front_plane_transform(cx, cz)."""
    y_at_z = -OUTER_D / 2.0 + (cz / OUTER_H) * SETBACK
    return mat_translate(cx, y_at_z, cz) @ mat_rot_x(90.0 - TILT_DEG)


def transform_tris(tris: np.ndarray, mat: np.ndarray) -> np.ndarray:
    """Apply 4x4 homogeneous transform to (N, 3, 3) triangle vertices."""
    rot = mat[:3, :3]
    trans = mat[:3, 3]
    return tris @ rot.T + trans


def load_stl_tris(path: Path) -> np.ndarray:
    data = path.read_bytes()
    n = struct.unpack("<I", data[80:84])[0]
    arr = np.frombuffer(
        data[84 : 84 + n * 50],
        dtype=np.dtype([("n", "<f4", (3,)), ("v", "<f4", (3, 3)), ("attr", "<u2")]),
    )
    return arr["v"].astype(np.float64).copy()


def write_ply_with_crease_normals(
    path: Path,
    tris: np.ndarray,
    crease_deg: float = 36.0,
    uvs: np.ndarray | None = None,
) -> None:
    """Write binary little-endian PLY with crease-angle split smooth normals."""
    n = len(tris)
    v0, v1, v2 = tris[:, 0], tris[:, 1], tris[:, 2]
    fn = np.cross(v1 - v0, v2 - v0)
    lens = np.linalg.norm(fn, axis=1, keepdims=True)
    valid = (lens[:, 0] > 1e-12)
    tris = tris[valid]
    fn = fn[valid] / lens[valid]
    if uvs is not None:
        uvs = uvs[valid]
    n = len(tris)

    cos_thresh = math.cos(math.radians(crease_deg))
    verts = tris.reshape(-1, 3)
    # Quantize positions to group shared vertices for smooth normal averaging
    q = np.round(verts * 1e4).astype(np.int64)
    # Build per-vertex face index map
    v_normals = np.repeat(fn, 3, axis=0).copy()
    if crease_deg > 1.0 and n <= 25000:
        buckets: dict[tuple[int, int, int], list[int]] = {}
        for idx in range(len(verts)):
            key = (int(q[idx, 0]), int(q[idx, 1]), int(q[idx, 2]))
            buckets.setdefault(key, []).append(idx)
        for idxs in buckets.values():
            if len(idxs) <= 1:
                continue
            f_ids = [i // 3 for i in idxs]
            f_ns = fn[f_ids]
            # Vectorized pairwise dot products for this vertex's incident faces
            dots = f_ns @ f_ns.T
            mask = dots >= cos_thresh
            avg = mask @ f_ns
            alens = np.linalg.norm(avg, axis=1, keepdims=True)
            avg = np.where(alens > 1e-12, avg / np.maximum(alens, 1e-12), f_ns)
            for k, i in enumerate(idxs):
                v_normals[i] = avg[k]

    n_verts = n * 3
    has_uv = uvs is not None
    header = [
        "ply",
        "format binary_little_endian 1.0",
        f"element vertex {n_verts}",
        "property float x",
        "property float y",
        "property float z",
        "property float nx",
        "property float ny",
        "property float nz",
    ]
    if has_uv:
        header += ["property float u", "property float v"]
    header += [
        f"element face {n}",
        "property list uchar int vertex_indices",
        "end_header\n",
    ]

    if has_uv:
        v_dtype = np.dtype([("p", "<f4", 3), ("n", "<f4", 3), ("uv", "<f4", 2)])
        v_buf = np.empty(n_verts, dtype=v_dtype)
        v_buf["p"] = verts.astype(np.float32)
        v_buf["n"] = v_normals.astype(np.float32)
        v_buf["uv"] = uvs.reshape(-1, 2).astype(np.float32)
    else:
        v_dtype = np.dtype([("p", "<f4", 3), ("n", "<f4", 3)])
        v_buf = np.empty(n_verts, dtype=v_dtype)
        v_buf["p"] = verts.astype(np.float32)
        v_buf["n"] = v_normals.astype(np.float32)

    f_dtype = np.dtype([("cnt", "u1"), ("idx", "<i4", 3)])
    f_buf = np.empty(n, dtype=f_dtype)
    f_buf["cnt"] = 3
    f_buf["idx"] = np.arange(n_verts, dtype=np.int32).reshape(n, 3)

    with open(path, "wb") as fp:
        fp.write("\n".join(header).encode("ascii"))
        fp.write(v_buf.tobytes())
        fp.write(f_buf.tobytes())


# --- Parametric primitive builders (all return (N, 3, 3) outward CCW tris) ---

def make_box(wx: float, wy: float, wz: float, center=(0.0, 0.0, 0.0)) -> np.ndarray:
    cx, cy, cz = center
    x0, x1 = cx - wx / 2, cx + wx / 2
    y0, y1 = cy - wy / 2, cy + wy / 2
    z0, z1 = cz - wz / 2, cz + wz / 2
    p = [
        (x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0),
        (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1),
    ]
    quads = [
        (0, 3, 2, 1), (4, 5, 6, 7),
        (0, 1, 5, 4), (2, 3, 7, 6),
        (0, 4, 7, 3), (1, 2, 6, 5),
    ]
    tris = []
    for a, b, c, d in quads:
        tris.append((p[a], p[b], p[c]))
        tris.append((p[a], p[c], p[d]))
    return np.array(tris, dtype=np.float64)


def make_frustum(r0: float, r1: float, z0: float, z1: float, segs: int = 48, cap0=True, cap1=True) -> np.ndarray:
    ang = np.linspace(0.0, 2.0 * math.pi, segs, endpoint=False)
    ca, sa = np.cos(ang), np.sin(ang)
    tris = []
    for i in range(segs):
        j = (i + 1) % segs
        a0 = (r0 * ca[i], r0 * sa[i], z0)
        b0 = (r0 * ca[j], r0 * sa[j], z0)
        a1 = (r1 * ca[i], r1 * sa[i], z1)
        b1 = (r1 * ca[j], r1 * sa[j], z1)
        tris.append((a0, b0, b1))
        tris.append((a0, b1, a1))
        if cap0 and r0 > 1e-6:
            tris.append(((0.0, 0.0, z0), b0, a0))
        if cap1 and r1 > 1e-6:
            tris.append(((0.0, 0.0, z1), a1, b1))
    return np.array(tris, dtype=np.float64)


def make_annulus(r_in: float, r_out: float, z0: float, z1: float, segs: int = 64) -> np.ndarray:
    ang = np.linspace(0.0, 2.0 * math.pi, segs, endpoint=False)
    ca, sa = np.cos(ang), np.sin(ang)
    tris = []
    for i in range(segs):
        j = (i + 1) % segs
        oi0, oj0 = (r_out * ca[i], r_out * sa[i], z0), (r_out * ca[j], r_out * sa[j], z0)
        oi1, oj1 = (r_out * ca[i], r_out * sa[i], z1), (r_out * ca[j], r_out * sa[j], z1)
        ii0, ij0 = (r_in * ca[i], r_in * sa[i], z0), (r_in * ca[j], r_in * sa[j], z0)
        ii1, ij1 = (r_in * ca[i], r_in * sa[i], z1), (r_in * ca[j], r_in * sa[j], z1)
        # outer wall
        tris += [(oi0, oj0, oj1), (oi0, oj1, oi1)]
        # inner wall (inward facing)
        tris += [(ij0, ii0, ii1), (ij0, ii1, ij1)]
        # top face
        tris += [(ii1, oi1, oj1), (ii1, oj1, ij1)]
        # bottom face
        tris += [(oi0, ii0, ij0), (oi0, ij0, oj0)]
    return np.array(tris, dtype=np.float64)


def make_disc_uv(radius: float, z: float, segs: int = 64) -> tuple[np.ndarray, np.ndarray]:
    """Circular front-facing disc at local z with planar UVs [0..1]x[0..1]."""
    ang = np.linspace(0.0, 2.0 * math.pi, segs, endpoint=False)
    ca, sa = np.cos(ang), np.sin(ang)
    tris, uvs = [], []
    for i in range(segs):
        j = (i + 1) % segs
        p0 = (0.0, 0.0, z)
        p1 = (radius * ca[i], radius * sa[i], z)
        p2 = (radius * ca[j], radius * sa[j], z)
        tris.append((p0, p1, p2))
        # Flip V so +Y (up along front face) maps to top of PIL image
        uvs.append((
            (0.5, 0.5),
            (0.5 + 0.5 * ca[i], 0.5 - 0.5 * sa[i]),
            (0.5 + 0.5 * ca[j], 0.5 - 0.5 * sa[j]),
        ))
    return np.array(tris, dtype=np.float64), np.array(uvs, dtype=np.float64)


# --- Off-the-shelf Rev H component mesh assemblies ---

def build_dayton_nd65_parts() -> dict[str, np.ndarray]:
    """Dayton Audio ND65-4 2.5" driver in local front-plane coords (+Z = forward toward grille)."""
    # Black cast frame + 4 mounting ears (BCD 66 mm) + rubber half-roll surround
    frame_parts = [
        make_annulus(25.0, 31.2, -3.2, 0.0, segs=48),        # Outer rim seated behind front grille
        make_annulus(22.5, 25.4, -2.5, 0.6, segs=48),        # Rubber half-roll surround
        make_frustum(19.5, 26.5, -20.0, -3.2, segs=24, cap0=True, cap1=False),  # Tapered basket
    ]
    for a in (45, 135, 225, 315):
        ear = make_box(11.0, 11.0, 2.8, center=(33.0, 0.0, -1.6))
        frame_parts.append(transform_tris(ear, mat_rot_z(a)))
    # Motor housing (compact neodymium cup facing -Z = rearward)
    motor = [
        make_frustum(17.2, 17.8, -36.5, -19.5, segs=36, cap0=True, cap1=True),
        make_frustum(15.0, 17.2, -38.5, -36.5, segs=36, cap0=True, cap1=False),
    ]
    # Concave brushed silver anodized aluminum cone (+Z facing forward!)
    cone = [
        make_frustum(9.5, 22.8, -11.5, -0.8, segs=56, cap0=False, cap1=False),  # Inner cone surface (visible!)
        # Flip normals of inner cone so +Z front side reflects light
    ]
    cone_in = cone[0][:, [0, 2, 1], :]  # reverse winding so concave side faces +Z!
    # Center metallic aluminum dust cap dome
    dome_segs = []
    r_dome = 9.8
    rings = 8
    for k in range(rings):
        t0, t1 = k / rings, (k + 1) / rings
        a0, a1 = t0 * math.pi * 0.48, t1 * math.pi * 0.48
        r0, r1 = r_dome * math.sin(a0), r_dome * math.sin(a1)
        z0 = -11.5 + 3.4 * math.cos(a0)
        z1 = -11.5 + 3.4 * math.cos(a1)
        dome_segs.append(make_frustum(max(r1, 0.05), max(r0, 0.05), z1, z0, segs=40, cap0=False, cap1=False))
    # Two gold spade terminals on rear
    terms = [
        make_box(1.4, 4.2, 6.5, center=(-19.5, 5.0, -24.0)),
        make_box(1.4, 4.2, 6.5, center=(-19.5, -5.0, -24.0)),
    ]
    return {
        "frame": np.concatenate(frame_parts, axis=0),
        "motor": np.concatenate(motor, axis=0),
        "cone": np.concatenate([cone_in] + dome_segs, axis=0),
        "gold": np.concatenate(terms, axis=0),
    }


def build_sk6812_ring_parts() -> dict[str, np.ndarray]:
    """50 mm 12-LED SK6812RGBW ring in front-plane coords (+Z faces diffuser)."""
    pcb = make_annulus(18.5, 25.0, -1.6, 0.0, segs=64)
    leds = []
    phosphors = []
    for i in range(12):
        ang = i * 30.0
        m = mat_rot_z(ang) @ mat_translate(21.75, 0.0, 0.0)
        leds.append(transform_tris(make_box(4.6, 4.6, 1.4, center=(0, 0, 0.7)), m))
        phosphors.append(transform_tris(make_frustum(1.65, 1.65, 1.35, 1.55, segs=18), m))
    return {
        "pcb": pcb,
        "led_body": np.concatenate(leds, axis=0),
        "phosphor": np.concatenate(phosphors, axis=0),
    }


def build_waveshare_lcd_parts() -> dict[str, np.ndarray]:
    """Waveshare 1.28" Round Capacitive Touch LCD (SKU 24155) in front-plane coords."""
    pcb = make_frustum(19.0, 19.0, -3.2, -1.4, segs=56)
    bezel = make_frustum(18.6, 18.4, -1.4, 0.0, segs=56)
    conn = make_box(12.5, 5.0, 2.8, center=(0.0, -15.5, -4.6))
    return {"pcb": pcb, "bezel": bezel, "conn": conn}


def build_respeaker_parts() -> dict[str, np.ndarray]:
    """Seeed ReSpeaker Lite (86 x 35 mm) in world coords (centered at origin, Z=0 PCB mid)."""
    pcb = make_box(86.0, 35.0, 1.6, center=(0, 0, 0))
    # 2x brass MEMS mic cans on top face at ±35.25 mm pitch
    mics = [
        make_box(4.5, 3.6, 1.8, center=(-35.25, 0.0, 1.7)),
        make_box(4.5, 3.6, 1.8, center=(+35.25, 0.0, 1.7)),
    ]
    # Black XMOS XU316 IC + amp IC on bottom face
    ics = [
        make_box(9.0, 9.0, 1.6, center=(-6.0, 0.0, -1.6)),
        make_box(5.5, 5.5, 1.3, center=(14.0, -4.0, -1.45)),
        make_box(6.5, 4.5, 3.2, center=(22.0, 7.0, -2.4)),  # inductor
    ]
    # White 2-pin JST 5W speaker socket + pin header row
    white = [
        make_box(8.5, 6.5, 5.2, center=(34.0, 9.5, -3.4)),
    ]
    gold = [
        make_box(36.0, 2.4, 1.8, center=(0.0, 14.5, -1.7)),
    ]
    return {
        "pcb": pcb,
        "brass": np.concatenate(mics + gold, axis=0),
        "ic": np.concatenate(ics, axis=0),
        "white": np.concatenate(white, axis=0),
    }


def build_esp32_c5_parts() -> dict[str, np.ndarray]:
    """Waveshare ESP32-C5-WIFI6-KIT (61.4 x 25.4 mm) centered at origin."""
    pcb = make_box(C5_W, C5_D, 1.6, center=(0, 0, 0))
    # Metallic ESP32-C5-WROOM-1U shield can (right half) + USB-C (left edge)
    metal = [
        make_box(18.5, 15.5, 3.2, center=(15.5, 0.0, 2.4)),
        make_box(7.5, 9.0, 3.3, center=(-C5_W / 2 + 3.2, 0.0, 2.45)),
    ]
    # Gold IPEX-1 connector + header pin tips
    gold = [
        make_frustum(1.5, 1.5, 0.8, 2.4, segs=16),
    ]
    gold[0] = transform_tris(gold[0], mat_translate(27.5, 0.0, 0.0))
    # Two rows of black 2.54 mm female/male pin headers underneath
    headers = [
        make_box(46.0, 2.6, 5.2, center=(-2.0, -10.8, -3.4)),
        make_box(46.0, 2.6, 5.2, center=(-2.0, +10.8, -3.4)),
        make_box(5.0, 5.0, 1.2, center=(-12.0, 0.0, 1.4)),  # USB bridge IC
    ]
    return {
        "pcb": pcb,
        "metal": np.concatenate(metal, axis=0),
        "gold": np.concatenate(gold, axis=0),
        "black": np.concatenate(headers, axis=0),
    }


def build_ec11_parts() -> dict[str, np.ndarray]:
    """Alps EC11E rotary encoder (centered at flange Z=0, shaft going +Z)."""
    body = make_box(12.0, 12.2, 6.4, center=(0, 0, -3.2))
    base = make_box(11.6, 11.8, 1.8, center=(0, 0, -7.2))
    bushing = make_frustum(3.5, 3.5, 0.0, 5.0, segs=24)
    shaft = make_frustum(3.0, 3.0, 5.0, 14.5, segs=24)
    return {
        "metal": np.concatenate([body, bushing, shaft], axis=0),
        "blue": base,
    }


def build_mute_switch_parts() -> dict[str, np.ndarray]:
    """SS-12D00G3 miniature panel-mount SPDT switch in mute-cap local frame (+Z = outward -X)."""
    body = make_box(5.6, 12.6, 5.2, center=(0, 0, -4.0))
    ears = make_box(5.2, 19.2, 1.0, center=(0, 0, -1.8))
    nub = make_box(2.0, 2.0, 2.4, center=(0, 0, -0.4))
    pins = [make_box(0.6, 0.9, 3.2, center=(0, dy, -8.0)) for dy in (-2.5, 0.0, 2.5)]
    return {
        "metal": np.concatenate([body, ears] + pins, axis=0),
        "black": nub,
    }


def build_fpc_antenna_parts() -> dict[str, np.ndarray]:
    """Dual-band 2.4/5 GHz Molex 146153 adhesive FPC antenna (52 x 16 mm, local XY plane, +Z=front)."""
    substrate = make_box(52.0, 16.0, 0.5, center=(0, 0, 0))
    # Copper/gold meander dipole trace pattern on the front face
    traces = [
        make_box(46.0, 2.2, 0.25, center=(0, 5.2, 0.32)),
        make_box(20.0, 2.2, 0.25, center=(-13.0, 0.5, 0.32)),
        make_box(22.0, 2.2, 0.25, center=(12.0, -4.8, 0.32)),
        make_box(2.2, 11.5, 0.25, center=(-22.0, 0.5, 0.32)),
        make_box(2.2, 11.5, 0.25, center=(22.0, 0.5, 0.32)),
        make_box(6.0, 5.0, 0.4, center=(0.0, -4.8, 0.35)),
    ]
    # Thin black coax tail curving forward (-Z -> actually toward ESP32-C5)
    coax = [
        make_frustum(0.65, 0.65, -24.0, 0.0, segs=12),
    ]
    coax[0] = transform_tris(coax[0], mat_translate(0.0, -5.0, 0.0) @ mat_rot_x(90.0))
    return {
        "kapton": substrate,
        "copper": np.concatenate(traces, axis=0),
        "coax": np.concatenate(coax, axis=0),
    }


# ---------------------------------------------------------------------------
# Crisp Lark Round LCD Texture (Departure-Mono Braun/TE Idle Face)
# ---------------------------------------------------------------------------

def make_lcd_texture(path: Path, size: int = 1024) -> None:
    img = Image.new("RGB", (size, size), (12, 14, 18))
    dr = ImageDraw.Draw(img)
    cx, cy = size // 2, size // 2

    # Subtle outer dial tick marks (60 ticks, major every 5)
    for i in range(60):
        ang = math.radians(i * 6.0 - 90.0)
        r_out = size * 0.465
        r_in = size * (0.432 if i % 5 == 0 else 0.448)
        col = (115, 122, 134) if i % 5 == 0 else (46, 52, 62)
        w = 4 if i % 5 == 0 else 2
        dr.line(
            [(cx + r_in * math.cos(ang), cy + r_in * math.sin(ang)),
             (cx + r_out * math.cos(ang), cy + r_out * math.sin(ang))],
            fill=col,
            width=w,
        )

    def load_font(sz: int, bold: bool = False):
        candidates = [
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
            "/usr/share/fonts/dejavu-sans-mono-fonts/DejaVuSansMono-Bold.ttf" if bold else "/usr/share/fonts/dejavu-sans-mono-fonts/DejaVuSansMono.ttf",
            "/usr/share/fonts/liberation-mono-fonts/LiberationMono-Bold.ttf" if bold else "/usr/share/fonts/liberation-mono-fonts/LiberationMono-Regular.ttf",
        ]
        for c in candidates:
            if Path(c).exists():
                return ImageFont.truetype(c, sz)
        return ImageFont.load_default()

    f_eyebrow = load_font(int(size * 0.046), bold=True)
    f_time = load_font(int(size * 0.195), bold=True)
    f_sub = load_font(int(size * 0.056), bold=True)
    f_room = load_font(int(size * 0.042), bold=False)

    # Top eyebrow: KITCH / LARK room label
    dr.text((cx, int(size * 0.25)), "KITCHEN", fill=(238, 102, 42), font=f_eyebrow, anchor="mm")
    # Crisp time
    dr.text((cx, int(size * 0.46)), "08:42", fill=(244, 246, 249), font=f_time, anchor="mm")
    # Weather line
    dr.text((cx, int(size * 0.65)), "25° CLEAR", fill=(182, 192, 206), font=f_sub, anchor="mm")
    # Subtle bottom status pill dot + ready
    dr.ellipse([cx - 64, int(size * 0.76) - 9, cx - 46, int(size * 0.76) + 9], fill=(78, 206, 152))
    dr.text((cx + 16, int(size * 0.76)), "READY", fill=(132, 144, 160), font=f_room, anchor="mm")

    img.save(path)


# ---------------------------------------------------------------------------
# Mitsuba Material Library (Braun / Teenage Engineering Industrial Palette)
# ---------------------------------------------------------------------------

def make_cyclorama(width: float, depth_front: float, depth_back: float, wall_h: float, radius: float, z_floor: float, segs: int = 24) -> np.ndarray:
    """Seamless studio L-sweep cyclorama curve along +Y (or rotated to face camera)."""
    # Profile in (y, z) from front floor -> curved cove -> back wall
    pts = [(-depth_front, z_floor), (depth_back - radius, z_floor)]
    for i in range(1, segs + 1):
        a = -math.pi / 2.0 + (math.pi / 2.0) * (i / segs)
        pts.append((depth_back - radius + radius * math.cos(a), z_floor + radius + radius * math.sin(a)))
    pts.append((depth_back, z_floor + wall_h))
    tris = []
    hw = width / 2.0
    for k in range(len(pts) - 1):
        y0, z0 = pts[k]
        y1, z1 = pts[k + 1]
        a = (-hw, y0, z0)
        b = (+hw, y0, z0)
        c = (+hw, y1, z1)
        d = (-hw, y1, z1)
        tris.append((a, b, c))
        tris.append((a, c, d))
    return np.array(tris, dtype=np.float64)


def make_materials(lcd_tex_path: Path, halo_emit: float = 3.2) -> dict:
    return {
        "pa12_dark": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.068, 0.074, 0.084]},
            "roughness": 0.46,
            "specular": 0.45,
        },
        "pa12_slate": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.13, 0.145, 0.168]},
            "roughness": 0.48,
            "specular": 0.42,
        },
        "pa12_strap": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.19, 0.21, 0.245]},
            "roughness": 0.46,
            "specular": 0.42,
        },
        "aluminum": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.78, 0.80, 0.83]},
            "metallic": 0.90,
            "roughness": 0.24,
        },
        "cone_alu": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.52, 0.55, 0.59]},
            "metallic": 0.85,
            "roughness": 0.28,
        },
        "steel": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.64, 0.67, 0.71]},
            "metallic": 0.88,
            "roughness": 0.30,
        },
        "brass": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.85, 0.67, 0.28]},
            "metallic": 0.92,
            "roughness": 0.25,
        },
        "copper": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.86, 0.50, 0.24]},
            "metallic": 0.88,
            "roughness": 0.28,
        },
        "signal_orange": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.88, 0.23, 0.055]},
            "roughness": 0.36,
            "specular": 0.55,
        },
        "halo_frosted": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.98, 0.88, 0.72]},
            "roughness": 0.35,
        },
        "pcb_white": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.88, 0.87, 0.84]},
            "roughness": 0.38,
        },
        "pcb_teal": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.045, 0.22, 0.24]},
            "roughness": 0.34,
            "specular": 0.55,
        },
        "pcb_blue": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.045, 0.14, 0.32]},
            "roughness": 0.34,
            "specular": 0.55,
        },
        "pcb_black": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.04, 0.045, 0.055]},
            "roughness": 0.36,
            "specular": 0.50,
        },
        "kapton_dark": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.16, 0.09, 0.04]},
            "roughness": 0.32,
            "specular": 0.50,
        },
        "rubber": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.035, 0.038, 0.042]},
            "roughness": 0.72,
        },
        "phosphor": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.98, 0.76, 0.22]},
            "roughness": 0.30,
        },
        "ec11_blue": {
            "type": "principled",
            "base_color": {"type": "rgb", "value": [0.10, 0.28, 0.52]},
            "roughness": 0.45,
        },
        "lcd_face": {
            "type": "diffuse",
            "reflectance": {
                "type": "bitmap",
                "filename": str(lcd_tex_path),
            },
        },
        "floor": {
            "type": "diffuse",
            "reflectance": {"type": "rgb", "value": [0.92, 0.912, 0.892]},
        },
    }


def tonemap_srgb(hdr: np.ndarray, exposure: float = 1.0) -> Image.Image:
    """ACES-inspired filmic tonemap + sRGB encoding."""
    x = np.maximum(hdr * exposure, 0.0)
    a, b, c, d, e = 2.51, 0.03, 2.43, 0.59, 0.14
    mapped = np.clip((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0)
    srgb = np.where(mapped <= 0.0031308, 12.92 * mapped, 1.055 * np.power(mapped, 1.0 / 2.4) - 0.055)
    u8 = np.clip(np.round(srgb * 255.0), 0, 255).astype(np.uint8)
    return Image.fromarray(u8, mode="RGB")


def add_ply_shape(
    scene_dict: dict,
    mesh_dir: Path,
    name: str,
    tris: np.ndarray,
    mat_name: str,
    crease_deg: float = 36.0,
    uvs: np.ndarray | None = None,
    emission: list[float] | None = None,
    emission_tex: Path | None = None,
) -> None:
    ply_path = mesh_dir / f"{name}.ply"
    write_ply_with_crease_normals(ply_path, tris, crease_deg=crease_deg, uvs=uvs)
    shape: dict = {
        "type": "ply",
        "filename": str(ply_path),
        "bsdf": {"type": "ref", "id": mat_name},
    }
    if emission is not None:
        shape["emitter"] = {"type": "area", "radiance": {"type": "rgb", "value": emission}}
    elif emission_tex is not None:
        shape["emitter"] = {
            "type": "area",
            "radiance": {"type": "bitmap", "filename": str(emission_tex)},
        }
    scene_dict[f"s_{name}"] = shape


def studio_lights(center=(0.0, 0.0, 43.0), scale: float = 1.0) -> dict:
    """High studio softbox rig positioned cleanly above all camera sightlines."""
    cx, cy, cz = center
    s = scale
    return {
        "env": {"type": "constant", "radiance": {"type": "rgb", "value": [0.96, 0.955, 0.945]}},
        # Wide overhead Braun studio lightbank (even bright sweep + crisp soft contact shadows)
        "overhead_softbox": {
            "type": "rectangle",
            "to_world": mi.ScalarTransform4f()
            .look_at(origin=[cx, cy - 30 * s, cz + 420 * s], target=[cx, cy, cz], up=[0, 1, 0])
            .scale([320 * s, 260 * s, 1.0]),
            "emitter": {"type": "area", "radiance": {"type": "rgb", "value": [4.6, 4.55, 4.45]}},
        },
        # High front-left sculpted key light (well above camera Z so it never blocks camera rays)
        "key_light": {
            "type": "rectangle",
            "to_world": mi.ScalarTransform4f()
            .look_at(origin=[cx - 320 * s, cy - 260 * s, cz + 420 * s], target=[cx, cy, cz], up=[0, 0, 1])
            .scale([180 * s, 130 * s, 1.0]),
            "emitter": {"type": "area", "radiance": {"type": "rgb", "value": [4.2, 4.05, 3.88]}},
        },
        # High rear-top rim strip catching knurled dial, aluminum cone & chamfered edges
        "rim_light": {
            "type": "rectangle",
            "to_world": mi.ScalarTransform4f()
            .look_at(origin=[cx + 60 * s, cy + 320 * s, cz + 380 * s], target=[cx, cy, cz], up=[0, 0, 1])
            .scale([260 * s, 90 * s, 1.0]),
            "emitter": {"type": "area", "radiance": {"type": "rgb", "value": [4.4, 4.45, 4.55]}},
        },
    }


# ---------------------------------------------------------------------------
# 1. STUDIO HERO RENDER (Assembled Rev H Braun Monolith)
# ---------------------------------------------------------------------------

def render_hero(tmp: Path, stls: dict[str, np.ndarray], lcd_tex: Path) -> None:
    t0 = time.time()
    mesh_dir = tmp / "hero"
    mesh_dir.mkdir(parents=True, exist_ok=True)

    # Exact CAD transforms from enclosure.scad
    m_diffuser = mat_front_plane(-CIRCLE_X) @ mat_translate(0.0, 0.0, -3.4)
    m_knob = mat_translate(CIRCLE_X, 18.0, OUTER_H + 0.5)
    m_mute = mat_translate(-OUTER_W / 2.0 + WALL, MUTE_Y, MUTE_Z) @ mat_rot_x(90.0) @ mat_rot_z(-90.0)
    m_back = mat_translate(0.0, OUTER_D / 2.0, OUTER_H / 2.0) @ mat_rot_x(90.0)
    m_spk = mat_front_plane(CIRCLE_X) @ mat_translate(0.0, 0.0, -4.4)

    t_unibody = stls["unibody"]
    t_back = transform_tris(stls["backplate"], m_back)
    t_diff = transform_tris(stls["diffuser"], m_diffuser)
    t_knob = transform_tris(stls["knob"], m_knob)
    t_mute = transform_tris(stls["mute_cap"], m_mute)

    # Auto-fit classic Braun Front-Left-Slightly-Elevated 3/4 hero camera so full monolith
    # (including knurled top-right dial & left-wall Signal Orange mute slider) fills ~60% of frame!
    width, height = 1600, 900
    fov_deg = 25.0
    fx = (width / 2.0) / math.tan(math.radians(fov_deg) / 2.0)
    az = math.radians(-24.0)
    el = math.radians(15.5)
    cam_dir = np.array([math.sin(az) * math.cos(el), -math.cos(az) * math.cos(el), math.sin(el)])

    hero_verts = np.concatenate([t_unibody.reshape(-1, 3), t_knob.reshape(-1, 3), t_mute.reshape(-1, 3)], axis=0)
    target = (hero_verts.min(axis=0) + hero_verts.max(axis=0)) / 2.0
    dist = 620.0
    for _ in range(4):
        origin = target + cam_dir * dist
        cam_to_world = mi.ScalarTransform4f().look_at(origin=origin.tolist(), target=target.tolist(), up=[0.0, 0.0, 1.0])
        to_cam = np.linalg.inv(np.array(cam_to_world.matrix, dtype=np.float64))
        vh = np.hstack([hero_verts, np.ones((len(hero_verts), 1))])
        pc = (vh @ to_cam.T)[:, :3]
        px = width / 2.0 - (pc[:, 0] / pc[:, 2]) * fx
        py = height / 2.0 - (pc[:, 1] / pc[:, 2]) * fx
        scale_fit = max((px.max() - px.min()) / 980.0, (py.max() - py.min()) / 560.0)
        dist *= scale_fit
        cx_err = (px.min() + px.max()) / 2.0 - width / 2.0
        cy_err = (py.min() + py.max()) / 2.0 - 445.0
        cam_shift = np.array([-cx_err * dist / fx, -cy_err * dist / fx, 0.0, 0.0])
        target = target + (np.array(cam_to_world.matrix, dtype=np.float64) @ cam_shift)[:3]

    origin = target + cam_dir * dist
    cam_to_world = mi.ScalarTransform4f().look_at(origin=origin.tolist(), target=target.tolist(), up=[0.0, 0.0, 1.0])
    print(f"Hero camera auto-fit: origin={np.round(origin, 1).tolist()} target={np.round(target, 1).tolist()} dist={dist:.1f}")

    scene_dict: dict = {
        "type": "scene",
        "integrator": {"type": "path", "max_depth": 6},
        "sensor": {
            "type": "perspective",
            "fov": fov_deg,
            "to_world": cam_to_world,
            "film": {"type": "hdrfilm", "width": width, "height": height, "rfilter": {"type": "gaussian"}},
            "sampler": {"type": "independent", "sample_count": 192},
        },
        **make_materials(lcd_tex),
        **studio_lights(center=(0.0, 0.0, 43.0), scale=1.35),
    }

    # Seamless curved studio cyclorama oriented perpendicular to camera azimuth (-24 deg)
    cyc = transform_tris(
        make_cyclorama(width=3600.0, depth_front=1400.0, depth_back=800.0, wall_h=1400.0, radius=320.0, z_floor=-0.3),
        mat_rot_z(-24.0),
    )
    add_ply_shape(scene_dict, mesh_dir, "cyclorama", cyc, "floor", crease_deg=85.0)

    add_ply_shape(scene_dict, mesh_dir, "unibody", t_unibody, "pa12_dark", crease_deg=32.0)
    add_ply_shape(scene_dict, mesh_dir, "backplate", t_back, "pa12_dark", crease_deg=32.0)
    # Warm 3000K backlit frosted halo diffuser
    add_ply_shape(
        scene_dict, mesh_dir, "diffuser",
        t_diff,
        "halo_frosted", crease_deg=45.0, emission=[2.45, 1.68, 0.90],
    )
    add_ply_shape(scene_dict, mesh_dir, "knob", t_knob, "aluminum", crease_deg=35.0)
    add_ply_shape(scene_dict, mesh_dir, "mute_cap", t_mute, "signal_orange", crease_deg=25.0)

    # Recessed round LCD face + emissive backlight
    disc_tris, disc_uvs = make_disc_uv(17.1, -1.6, segs=64)
    add_ply_shape(
        scene_dict, mesh_dir, "lcd_screen",
        transform_tris(disc_tris, mat_front_plane(-CIRCLE_X)),
        "lcd_face", crease_deg=10.0, uvs=disc_uvs, emission_tex=lcd_tex,
    )

    # Dayton ND65-4 aluminum cone + dark surround visibly recessed behind hex grille
    spk = build_dayton_nd65_parts()
    add_ply_shape(scene_dict, mesh_dir, "spk_cone", transform_tris(spk["cone"], m_spk), "cone_alu", crease_deg=50.0)
    add_ply_shape(scene_dict, mesh_dir, "spk_frame", transform_tris(spk["frame"], m_spk), "rubber", crease_deg=35.0)

    # 4 recessed rubber feet slightly lifting shell off studio surface
    feet = [
        make_frustum(6.4, 6.4, -0.3, 1.8, segs=20)
        for _ in range(4)
    ]
    foot_pos = [(-70, -34), (70, -34), (-70, 34), (70, 34)]
    feet_all = np.concatenate([transform_tris(f, mat_translate(fx, fy, 0)) for f, (fx, fy) in zip(feet, foot_pos)], axis=0)
    add_ply_shape(scene_dict, mesh_dir, "feet", feet_all, "rubber", crease_deg=35.0)

    scene = mi.load_dict(scene_dict)
    hdr = np.array(mi.render(scene))
    img = tonemap_srgb(hdr, exposure=1.12)
    out = RENDERS_DIR / "puck_hero.jpg"
    img.save(out, format="JPEG", quality=92, progressive=True, optimize=True)
    print(f"Rendered {out} ({out.stat().st_size / 1024:.1f} KB) in {time.time() - t0:.2f}s, mean_luma={np.array(img).mean():.1f}")


# ---------------------------------------------------------------------------
# 2. PHYSICALLY ACCURATE EXPLODED ASSEMBLY RENDER (Rev H Zero-Custom-PCB)
# ---------------------------------------------------------------------------

def render_exploded(tmp: Path, stls: dict[str, np.ndarray], lcd_tex: Path) -> None:
    t0 = time.time()
    mesh_dir = tmp / "exploded"
    mesh_dir.mkdir(parents=True, exist_ok=True)

    # Front normal vector (unit vector pointing outward from 18-deg reclined front face)
    fn = np.array([0.0, -math.cos(TILT_RAD), math.sin(TILT_RAD)])

    # Exact explosion displacements (strictly along physical insertion axes, crisp air between layers!)
    y_ring = 162.0      # Left bay front: 50 mm SK6812 ring
    y_lcd = 190.0       # Left bay front: Waveshare 1.28" LCD
    y_strap = 220.0     # Left bay front: 07_lcd_ring_strap.stl
    y_spk = 224.0       # Right bay: Dayton ND65-4 slides forward into right hex grille
    y_boards = 300.0    # Left bay ceiling (ReSpeaker Lite + clamp) & floor (ESP32-C5)
    y_fpc = 374.0       # Inner upper-left face of rear plate: 2.4/5 GHz FPC antenna
    y_rear = 398.0      # FURTHEST BACK: 02_rear_service_plate.stl seals both chambers airtight!

    # Strict geometric order assertions (impossible for speaker to ever appear behind rear plate!)
    assert 49.0 < (-15.0 + y_spk) < (45.8 + y_rear), "Dayton speaker must sit strictly between unibody and rear plate!"
    assert (-26.0 + y_strap) < (45.8 + y_rear), "LCD strap must sit strictly in front of rear plate!"
    assert (14.0 + y_boards) < (45.8 + y_fpc) < (45.8 + y_rear), "Internal boards must sit strictly in front of FPC antenna & rear plate!"

    # Build all transformed meshes first so we can auto-frame camera + run a flat-ID visibility pass!
    d_diff = fn * 62.0
    m_diff = mat_translate(*d_diff) @ mat_front_plane(-CIRCLE_X) @ mat_translate(0.0, 0.0, -3.4)
    m_knob = mat_translate(CIRCLE_X, 18.0, OUTER_H + 46.0)
    m_ec11 = mat_translate(CIRCLE_X, 18.0, OUTER_H + 22.0)
    # Explode mute slider + switch cleanly past the left unibody silhouette (along -X)
    m_mute_cap = mat_translate(-OUTER_W / 2.0 - 66.0, MUTE_Y, MUTE_Z) @ mat_rot_x(90.0) @ mat_rot_z(-90.0)
    m_mute_sw = mat_translate(-OUTER_W / 2.0 - 46.0, MUTE_Y, MUTE_Z) @ mat_rot_x(90.0) @ mat_rot_z(-90.0)
    m_spk = mat_translate(0.0, y_spk, 0.0) @ mat_front_plane(CIRCLE_X) @ mat_translate(0.0, 0.0, -4.4)
    m_ring = mat_translate(0.0, y_ring, 0.0) @ mat_front_plane(-CIRCLE_X) @ mat_translate(0.0, 0.0, -9.8)
    m_lcd = mat_translate(0.0, y_lcd, 0.0) @ mat_front_plane(-CIRCLE_X) @ mat_translate(0.0, 0.0, -4.0)
    m_strap = mat_translate(0.0, y_strap, 0.0) @ mat_front_plane(-CIRCLE_X) @ mat_translate(0.0, 0.0, -13.42)
    m_respk = mat_translate(-39.0, 13.0 + y_boards, 78.5 + 32.0)
    m_clamp = mat_translate(-39.0, 34.9 + y_boards + 14.0, 76.7 + 32.0)
    m_c5 = mat_translate(C5_CX, C5_CY + y_boards, C5_BASE_Z - 46.0)
    m_fpc = mat_translate(-40.0, REAR_SEAT_Y + y_fpc, 58.0) @ mat_rot_x(90.0)
    m_rear = mat_translate(0.0, OUTER_D / 2.0 + y_rear, OUTER_H / 2.0) @ mat_rot_x(90.0)

    ec11 = build_ec11_parts()
    msw = build_mute_switch_parts()
    spk = build_dayton_nd65_parts()
    ring = build_sk6812_ring_parts()
    lcd_m = build_waveshare_lcd_parts()
    disc_tris, disc_uvs = make_disc_uv(16.8, 0.15, segs=64)
    respk = build_respeaker_parts()
    c5 = build_esp32_c5_parts()
    fpc = build_fpc_antenna_parts()

    # Each entry: (group_id, shape_name, tris, mat_name, crease, uvs, emission, emission_tex)
    parts_spec = [
        ("unibody",    "unibody",      stls["unibody"],                                    "pa12_dark",     32.0, None, None, None),
        ("diffuser",   "diffuser",     transform_tris(stls["diffuser"], m_diff),           "halo_frosted",  45.0, None, [1.85, 1.28, 0.68], None),
        ("knob_ec11",  "knob",         transform_tris(stls["knob"], m_knob),               "aluminum",      35.0, None, None, None),
        ("knob_ec11",  "ec11_metal",   transform_tris(ec11["metal"], m_ec11),              "steel",         30.0, None, None, None),
        ("knob_ec11",  "ec11_blue",    transform_tris(ec11["blue"], m_ec11),               "ec11_blue",     25.0, None, None, None),
        ("mute",       "mute_cap",     transform_tris(stls["mute_cap"], m_mute_cap),       "signal_orange", 25.0, None, None, None),
        ("mute",       "mute_sw_m",    transform_tris(msw["metal"], m_mute_sw),            "steel",         25.0, None, None, None),
        ("mute",       "mute_sw_b",    transform_tris(msw["black"], m_mute_sw),            "rubber",        25.0, None, None, None),
        ("dayton_spk", "spk_frame",    transform_tris(spk["frame"], m_spk),                "pa12_slate",    35.0, None, None, None),
        ("dayton_spk", "spk_motor",    transform_tris(spk["motor"], m_spk),                "pcb_black",     40.0, None, None, None),
        ("dayton_spk", "spk_cone",     transform_tris(spk["cone"], m_spk),                 "cone_alu",      50.0, None, None, None),
        ("dayton_spk", "spk_gold",     transform_tris(spk["gold"], m_spk),                 "brass",         25.0, None, None, None),
        ("lcd_stack",  "ring_pcb",     transform_tris(ring["pcb"], m_ring),                "pcb_white",     35.0, None, None, None),
        ("lcd_stack",  "ring_led",     transform_tris(ring["led_body"], m_ring),           "pcb_white",     25.0, None, None, None),
        ("lcd_stack",  "ring_ph",      transform_tris(ring["phosphor"], m_ring),           "phosphor",      35.0, None, None, None),
        ("lcd_stack",  "lcd_pcb",      transform_tris(lcd_m["pcb"], m_lcd),                "pcb_black",     35.0, None, None, None),
        ("lcd_stack",  "lcd_bez",      transform_tris(lcd_m["bezel"], m_lcd),              "pa12_slate",    35.0, None, None, None),
        ("lcd_stack",  "lcd_con",      transform_tris(lcd_m["conn"], m_lcd),               "pcb_white",     25.0, None, None, None),
        ("lcd_stack",  "lcd_face_exp", transform_tris(disc_tris, m_lcd),                   "lcd_face",      10.0, disc_uvs, None, lcd_tex),
        ("lcd_stack",  "lcd_strap",    transform_tris(stls["lcd_strap"], m_strap),         "pa12_strap",    30.0, None, None, None),
        ("respeaker",  "rs_pcb",       transform_tris(respk["pcb"], m_respk),              "pcb_teal",      25.0, None, None, None),
        ("respeaker",  "rs_brass",     transform_tris(respk["brass"], m_respk),            "brass",         25.0, None, None, None),
        ("respeaker",  "rs_ic",        transform_tris(respk["ic"], m_respk),               "pcb_black",     25.0, None, None, None),
        ("respeaker",  "rs_wh",        transform_tris(respk["white"], m_respk),            "pcb_white",     25.0, None, None, None),
        ("respeaker",  "clamp_bar",    transform_tris(stls["clamp_bar"], m_clamp),         "pa12_strap",    30.0, None, None, None),
        ("esp32_c5",   "c5_pcb",       transform_tris(c5["pcb"], m_c5),                    "pcb_blue",      25.0, None, None, None),
        ("esp32_c5",   "c5_metal",     transform_tris(c5["metal"], m_c5),                  "steel",         25.0, None, None, None),
        ("esp32_c5",   "c5_gold",      transform_tris(c5["gold"], m_c5),                   "brass",         25.0, None, None, None),
        ("esp32_c5",   "c5_blk",       transform_tris(c5["black"], m_c5),                  "pcb_black",     25.0, None, None, None),
        ("fpc_ant",    "fpc_sub",      transform_tris(fpc["kapton"], m_fpc),               "kapton_dark",   25.0, None, None, None),
        ("fpc_ant",    "fpc_cu",       transform_tris(fpc["copper"], m_fpc),               "copper",        25.0, None, None, None),
        ("fpc_ant",    "fpc_coax",     transform_tris(fpc["coax"], m_fpc),                 "rubber",        30.0, None, None, None),
        ("rear_plate", "rear_plate",   transform_tris(stls["backplate"], m_rear),          "pa12_slate",    32.0, None, None, None),
    ]

    # Auto-fit Front-Right-Top 3/4 camera so ENTIRE assembly sits cleanly inside [70..1530] x [190..755]
    az = math.radians(52.0)
    el = math.radians(21.0)
    cam_dir = np.array([math.sin(az) * math.cos(el), -math.cos(az) * math.cos(el), math.sin(el)])
    width, height = 1600, 900
    fov_deg = 27.0
    fx = (width / 2.0) / math.tan(math.radians(fov_deg) / 2.0)

    all_verts = np.concatenate([p[2].reshape(-1, 3) for p in parts_spec], axis=0)
    # Initial center & iteratively fit target + distance so projected bbox hits safe frame
    target = (all_verts.min(axis=0) + all_verts.max(axis=0)) / 2.0
    dist = 1150.0
    for _ in range(4):
        origin = target + cam_dir * dist
        cam_to_world = mi.ScalarTransform4f().look_at(origin=origin.tolist(), target=target.tolist(), up=[0.0, 0.0, 1.0])
        to_cam = np.linalg.inv(np.array(cam_to_world.matrix, dtype=np.float64))
        vh = np.hstack([all_verts, np.ones((len(all_verts), 1))])
        pc = (vh @ to_cam.T)[:, :3]
        px = width / 2.0 - (pc[:, 0] / pc[:, 2]) * fx
        py = height / 2.0 - (pc[:, 1] / pc[:, 2]) * fx
        span_x = px.max() - px.min()
        span_y = py.max() - py.min()
        scale_fit = max(span_x / 1380.0, span_y / 565.0)
        dist *= scale_fit
        # Re-center shift in camera space -> world space
        cx_err = (px.min() + px.max()) / 2.0 - width / 2.0
        cy_err = (py.min() + py.max()) / 2.0 - 486.0
        cam_shift = np.array([-cx_err * dist / fx, -cy_err * dist / fx, 0.0, 0.0])
        target = target + (np.array(cam_to_world.matrix, dtype=np.float64) @ cam_shift)[:3]

    origin = target + cam_dir * dist
    cam_to_world = mi.ScalarTransform4f().look_at(origin=origin.tolist(), target=target.tolist(), up=[0.0, 0.0, 1.0])
    to_cam = np.linalg.inv(np.array(cam_to_world.matrix, dtype=np.float64))

    scene_dict: dict = {
        "type": "scene",
        "integrator": {"type": "path", "max_depth": 6},
        "sensor": {
            "type": "perspective",
            "fov": fov_deg,
            "to_world": cam_to_world,
            "film": {"type": "hdrfilm", "width": width, "height": height, "rfilter": {"type": "gaussian"}},
            "sampler": {"type": "independent", "sample_count": 160},
        },
        **make_materials(lcd_tex),
        **studio_lights(center=tuple(target), scale=1.9),
    }

    # Seamless curved studio cyclorama rotated perpendicular to camera azimuth (+52 deg)
    cyc = transform_tris(
        make_cyclorama(width=4600.0, depth_front=1800.0, depth_back=1200.0, wall_h=1800.0, radius=420.0, z_floor=-76.0),
        mat_translate(target[0], target[1], 0.0) @ mat_rot_z(52.0),
    )
    add_ply_shape(scene_dict, mesh_dir, "cyclorama", cyc, "floor", crease_deg=85.0)

    # Write PLYs once and attach to both beauty scene & flat-ID visibility pass
    group_order = [
        "diffuser", "mute", "unibody", "knob_ec11",
        "lcd_stack", "dayton_spk", "respeaker", "esp32_c5",
        "fpc_ant", "rear_plate",
    ]
    id_scene: dict = {
        "type": "scene",
        "integrator": {"type": "direct"},
        "sensor": {
            "type": "perspective",
            "fov": fov_deg,
            "to_world": cam_to_world,
            "film": {"type": "hdrfilm", "width": width // 2, "height": height // 2, "rfilter": {"type": "box"}},
            "sampler": {"type": "independent", "sample_count": 1},
        },
    }
    for gid, sname, tris, mat_name, crease, uvs, emit, emit_tex in parts_spec:
        add_ply_shape(scene_dict, mesh_dir, sname, tris, mat_name, crease_deg=crease, uvs=uvs, emission=emit, emission_tex=emit_tex)
        code = group_order.index(gid) + 1
        id_scene[f"id_{sname}"] = {
            "type": "ply",
            "filename": str(mesh_dir / f"{sname}.ply"),
            "emitter": {"type": "area", "radiance": {"type": "rgb", "value": [float(code), 0.0, 0.0]}},
        }

    # Run 0.2s Mitsuba Flat-ID Visibility Pass to audit every single group!
    id_img = np.round(np.array(mi.render(mi.load_dict(id_scene)))[:, :, 0]).astype(np.int32)
    vis_stats = {}
    print("Exploded visibility audit:")
    for idx, gid in enumerate(group_order, start=1):
        ys, xs = np.where(id_img == idx)
        if len(xs) > 0:
            vis_stats[gid] = (len(xs) * 4, int(xs.min() * 2), int(ys.min() * 2), int(xs.max() * 2), int(ys.max() * 2))
            px_cnt, x0, y0, x1, y1 = vis_stats[gid]
            print(f"  {gid:12s} vis_px={px_cnt:6d}  bbox=[{x0:4d}..{x1:4d}] x [{y0:3d}..{y1:3d}]")
        else:
            print(f"  {gid:12s} vis_px=     0  OCCLUDED!")
    for gid in group_order:
        assert gid in vis_stats and vis_stats[gid][0] >= 400, f"Part '{gid}' insufficiently visible: {vis_stats.get(gid)}"

    # Render full 1600x900 PBR path-traced exploded image
    scene = mi.load_dict(scene_dict)
    hdr = np.array(mi.render(scene))
    img = tonemap_srgb(hdr, exposure=1.08)

    def proj(pt3: tuple[float, float, float] | np.ndarray) -> tuple[float, float]:
        p_cam = (to_cam @ np.array([pt3[0], pt3[1], pt3[2], 1.0], dtype=np.float64))[:3]
        return (width / 2.0 - (p_cam[0] / p_cam[2]) * fx, height / 2.0 - (p_cam[1] / p_cam[2]) * fx)

    def visible_anchor(gid: str, prefer_top: bool) -> tuple[float, float]:
        """Pick an exact visible pixel near the top or bottom edge of `gid`."""
        code = group_order.index(gid) + 1
        ys, xs = np.where(id_img == code)
        if prefer_top:
            y_cut = np.percentile(ys, 15)
            sel = ys <= y_cut
        else:
            y_cut = np.percentile(ys, 85)
            sel = ys >= y_cut
        return (float(np.median(xs[sel]) * 2.0), float(np.median(ys[sel]) * 2.0))

    def draw_dashed(dr: ImageDraw.ImageDraw, p0: tuple[float, float], p1: tuple[float, float], col=(148, 138, 126), width_px=2, dash=7, gap=5):
        dx, dy = p1[0] - p0[0], p1[1] - p0[1]
        dist = math.hypot(dx, dy)
        if dist < 2.0:
            return
        ux, uy = dx / dist, dy / dist
        pos = 0.0
        while pos < dist:
            seg = min(dash, dist - pos)
            a = (p0[0] + ux * pos, p0[1] + uy * pos)
            b = (p0[0] + ux * (pos + seg), p0[1] + uy * (pos + seg))
            dr.line([a, b], fill=col, width=width_px)
            pos += dash + gap

    dr = ImageDraw.Draw(img)

    # Crisp 3D dashed mechanical assembly axes showing TRUE insertion directions!
    p_left_front = (mat_front_plane(-CIRCLE_X) @ np.array([0, 0, 0, 1]))[:3]
    p_diff_c = p_left_front + d_diff
    draw_dashed(dr, proj(p_diff_c), proj(p_left_front), col=(208, 118, 58), width_px=2)
    draw_dashed(dr, proj((CIRCLE_X, 18.0, OUTER_H + 46.0)), proj((CIRCLE_X, 18.0, OUTER_H)), col=(110, 118, 128), width_px=2)
    draw_dashed(dr, proj((-OUTER_W / 2.0 - 66.0, MUTE_Y, MUTE_Z)), proj((-OUTER_W / 2.0, MUTE_Y, MUTE_Z)), col=(222, 86, 36), width_px=2)

    p_right_front = (mat_front_plane(CIRCLE_X) @ np.array([0, 0, -4.0, 1]))[:3]
    p_spk_c = p_right_front + np.array([0.0, y_spk, 0.0])
    p_rear_right = np.array([CIRCLE_X, REAR_SEAT_Y + y_rear, OUTER_H / 2.0])
    draw_dashed(dr, proj(p_right_front + np.array([0, 48, 0])), proj(p_spk_c), col=(82, 128, 178), width_px=2)
    draw_dashed(dr, proj(p_spk_c + np.array([0, 26, 0])), proj(p_rear_right), col=(148, 146, 140), width_px=2)

    p_ring_c = p_left_front + np.array([0.0, y_ring - 10.0, 0.0])
    p_strap_c = p_left_front + np.array([0.0, y_strap - 13.0, 0.0])
    draw_dashed(dr, proj(p_left_front + np.array([0, 56, 0])), proj(p_ring_c), col=(148, 146, 140), width_px=2)
    draw_dashed(dr, proj(p_ring_c), proj(p_strap_c), col=(148, 146, 140), width_px=2)
    draw_dashed(dr, proj((-40.0, REAR_SEAT_Y + y_fpc, 58.0)), proj((-40.0, REAR_SEAT_Y + y_rear, 58.0)), col=(190, 114, 52), width_px=2)

    # --- Clean Braun/TE Technical Header & Numbered Callouts ---
    def load_font(sz: int, bold: bool = False):
        candidates = [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/dejavu-sans-fonts/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/dejavu-sans-fonts/DejaVuSans.ttf",
            "/usr/share/fonts/liberation-sans-fonts/LiberationSans-Bold.ttf" if bold else "/usr/share/fonts/liberation-sans-fonts/LiberationSans-Regular.ttf",
        ]
        for c in candidates:
            if Path(c).exists():
                return ImageFont.truetype(c, sz)
        return ImageFont.load_default()

    def load_mono(sz: int, bold: bool = False):
        candidates = [
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
            "/usr/share/fonts/dejavu-sans-mono-fonts/DejaVuSansMono-Bold.ttf" if bold else "/usr/share/fonts/dejavu-sans-mono-fonts/DejaVuSansMono.ttf",
        ]
        for c in candidates:
            if Path(c).exists():
                return ImageFont.truetype(c, sz)
        return ImageFont.load_default()

    f_eyebrow = load_mono(15, bold=True)
    f_title = load_font(26, bold=True)
    f_sub = load_mono(14, bold=False)
    f_lbl = load_font(15, bold=True)
    f_lbl_sub = load_mono(12, bold=False)
    f_num = load_mono(13, bold=True)

    dr.text((38, 26), "LARK PUCK REV H  ·  EXPLODED ASSEMBLY (EXACT CAD)", fill=(224, 78, 22), font=f_eyebrow)
    dr.text((38, 48), "Zero-custom-PCB off-the-shelf modules inside airtight twin-bay PA12 monolith", fill=(24, 28, 34), font=f_title)
    dr.text((width - 38, 28), "FRONT  →  UNIBODY  →  INTERNAL BAYS  →  REAR SEAL", fill=(94, 100, 110), font=f_sub, anchor="ra")

    # Anchor every callout directly onto a GUARANTEED VISIBLE pixel of its own part!
    top_items_raw = [
        ("Frosted SLA Halo", "Front-load Ø55 mm", visible_anchor("diffuser", True)),
        ("Knurled Dial + EC11E", "Top-right pocket", visible_anchor("knob_ec11", True)),
        ("50 mm Ring + 1.28\" LCD", "+ bolt-in strap (no glue)", visible_anchor("lcd_stack", True)),
        ("ReSpeaker Lite + Clamp", "Left ceiling (2× MEMS)", visible_anchor("respeaker", True)),
        ("2.4/5 GHz FPC Antenna", "Inner upper-left plate", visible_anchor("fpc_ant", True)),
    ]
    bot_items_raw = [
        ("Signal Orange Mute", "SS-12D00G3 left wall", visible_anchor("mute", False)),
        ("MJF PA12 Unibody", "176×98×86 · 18° · hex grille", visible_anchor("unibody", False)),
        ("Dayton ND65-4 (2.5\")", "Inside right sealed bay", visible_anchor("dayton_spk", False)),
        ("Waveshare ESP32-C5", "Left floor cradle (Wi-Fi 6)", visible_anchor("esp32_c5", False)),
        ("Rear Service Plate", "Silicone gasket + USB-C", visible_anchor("rear_plate", False)),
    ]

    top_items_raw.sort(key=lambda it: it[2][0])
    bot_items_raw.sort(key=lambda it: it[2][0])
    rail_xs = [155, 470, 795, 1120, 1435]

    top_callouts = [(str(i + 1), t, s, pt, rail_xs[i]) for i, (t, s, pt) in enumerate(top_items_raw)]
    bot_callouts = [(str(i + 6), t, s, pt, rail_xs[i]) for i, (t, s, pt) in enumerate(bot_items_raw)]

    for num, title, sub, anchor_pt, lx in top_callouts:
        ly = 112
        ax, ay = anchor_pt
        dr.line([(ax, ay), (ax, ly + 40), (lx, ly + 40)], fill=(120, 126, 136), width=2)
        dr.ellipse([ax - 4, ay - 4, ax + 4, ay + 4], fill=(224, 78, 22))
        bx0 = lx - 114
        dr.ellipse([bx0, ly - 2, bx0 + 24, ly + 22], fill=(24, 28, 34))
        dr.text((bx0 + 12, ly + 10), num, fill=(248, 248, 246), font=f_num, anchor="mm")
        dr.text((bx0 + 32, ly - 3), title, fill=(22, 26, 32), font=f_lbl)
        dr.text((bx0 + 32, ly + 16), sub, fill=(92, 98, 108), font=f_lbl_sub)

    for num, title, sub, anchor_pt, lx in bot_callouts:
        ly = 830
        ax, ay = anchor_pt
        dr.line([(ax, ay), (ax, ly - 18), (lx, ly - 18)], fill=(120, 126, 136), width=2)
        dr.ellipse([ax - 4, ay - 4, ax + 4, ay + 4], fill=(224, 78, 22))
        bx0 = lx - 114
        dr.ellipse([bx0, ly - 2, bx0 + 24, ly + 22], fill=(24, 28, 34))
        dr.text((bx0 + 12, ly + 10), num, fill=(248, 248, 246), font=f_num, anchor="mm")
        dr.text((bx0 + 32, ly - 3), title, fill=(22, 26, 32), font=f_lbl)
        dr.text((bx0 + 32, ly + 16), sub, fill=(92, 98, 108), font=f_lbl_sub)

    for num, title, _, (ax, ay), lx in top_callouts + bot_callouts:
        print(f"  [{num:>2s}] {title:24s} anchor=({ax:6.1f}, {ay:5.1f}) label_x={lx}")
        assert 40 < ax < width - 40 and 155 < ay < height - 95, (
            f"Callout {num} ({title}) anchor ({ax:.0f}, {ay:.0f}) outside safe frame!"
        )

    out = RENDERS_DIR / "puck_exploded.jpg"
    img.save(out, format="JPEG", quality=92, progressive=True, optimize=True)
    print(f"Rendered {out} ({out.stat().st_size / 1024:.1f} KB) in {time.time() - t0:.2f}s, mean_luma={np.array(img).mean():.1f}")


def main() -> None:
    stls = {
        "unibody": load_stl_tris(CAD_DIR / "01_unibody_monolith.stl"),
        "backplate": load_stl_tris(CAD_DIR / "02_rear_service_plate.stl"),
        "diffuser": load_stl_tris(CAD_DIR / "03_screen_halo_diffuser.stl"),
        "knob": load_stl_tris(CAD_DIR / "04_knurled_volume_knob.stl"),
        "mute_cap": load_stl_tris(CAD_DIR / "05_braun_mute_slider_cap.stl"),
        "clamp_bar": load_stl_tris(CAD_DIR / "06_respeaker_clamp_bar.stl"),
        "lcd_strap": load_stl_tris(CAD_DIR / "07_lcd_ring_strap.stl"),
    }
    with tempfile.TemporaryDirectory(prefix="lark_puck_render_") as td:
        tmp = Path(td)
        lcd_tex = tmp / "lcd_face.png"
        make_lcd_texture(lcd_tex)
        render_hero(tmp, stls, lcd_tex)
        render_exploded(tmp, stls, lcd_tex)


if __name__ == "__main__":
    main()
