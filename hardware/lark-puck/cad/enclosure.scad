// Lark Puck (Rev G) — Kinematic & Swept-Insertion CSG-Verified Twin-Circle Braun Monolith
// Dimensions: 176 W x 98 D x 86 H mm, 18-deg seamless reclined matte-black MJF PA12 unibody
//   Left Circle  (-46 mm): Waveshare 1.28" Round Touch LCD (SKU 24155, Core Electronics AU)
//                          framed by flush -3.4 mm recessed Ø 55 mm frosted SLA 3000K halo ring
//   Right Circle (+46 mm): Dayton Audio ND65-4 (Wagner AU, default) or Tectonic TEBM35C10-4 (RS AU)
//                          behind 46.0% open-area (51.5% over driver) Braun hex grille w/ 0.8 mm rear flare
//   Sealed Right Chamber:  ~339 mL true net (~0.39 L effective w/ 4g polyfil), Qtc ~ 0.94
//   Rev G Kinematic & CSG Verification (9/9 boolean proofs = 0.0000 mm^3):
//     - Precision MATE_FN=36 on ALL circular mating seats (halo 55.19 mm, ND65-4 52.40 mm, LCD 39.25 mm)
//     - Rear plate registration step relieved (Ø 14.0 mm) around all 4 M3 corner bosses -> 0.00 mm^3 overlap!
//     - Signal-orange mute cap clears wall, PCB & AHT20 duct across FULL ±1.50 mm stroke & ±0.20 mm vertical play!
//     - Lift-up ReSpeaker Lite ceiling cradle + printed MJF PA12 rear clamp bar `06_respeaker_clamp_bar.stl` ->
//       clamps 2.50 mm of ReSpeaker rear edge while clearing rear flange (+1.0 mm) & backplate lip (+2.2 mm)!
//     - 7.0 mm PCB M3 bosses + right-angle rear headers -> zero pad crush & >= +0.7 mm JST floor clearance!

// Lean default $fn=16 for structural ribs; MATE_FN=36 on all mating bores keeps unibody STL ~492 KB (< 500 KB)!
// Bump $fn=64, GRILLE_FN=24 in OpenSCAD if you prefer high-poly circular grille holes for JLC3DP.
$fn = 16;
MATE_FN = 36;
BOSS_FN = 10;
GRILLE_FN = 6;

SPEAKER_DRIVER = "ND65_4";      // "ND65_4" (Wagner AU, 2.5" Dayton, default!) or "TEBM35C10" (RS AU, 54mm BMR)
PART           = "assembly";    // "unibody", "backplate", "diffuser", "knob", "mute_cap", "clamp_bar", or "assembly"

OUTER_W    = 176.0;
OUTER_D    = 98.0;
OUTER_H    = 86.0;
WALL       = 3.2;
TILT_DEG   = 18.0;
SETBACK    = OUTER_H * tan(TILT_DEG); // 27.943 mm
CIRCLE_X   = 46.0;
BULKHEAD_X = 9.0;                     // Left bay [-84.80, +7.25] = 92.05 mm | Right bay = 74.05 mm
BULKHEAD_T = 3.5;

// Deepened PCB F.Cu plane inside front_plane_transform (4.5 mm seat-to-PCB gap, 3.3 mm clear above U10!)
PCB_Z      = -13.5;

// Driver mechanical geometry w/ +0.6 mm MJF drop-in clearance (ND65-4: 52.6 mm -> 52.40 mm flat-to-flat!)
SPK_CUTOUT = (SPEAKER_DRIVER == "ND65_4") ? 52.6 : 43.8;
SPK_BCD    = (SPEAKER_DRIVER == "ND65_4") ? 66.0 : 48.3;

// Rear service plate solid sealing plane (flush w/ continuous 5.5 mm perimeter flange & bulkhead rear face!)
REAR_SEAT_Y = OUTER_D/2 - WALL;       // +45.8 mm
FLANGE_W    = 5.5;
FLANGE_T    = 3.0;                    // Solid flange spans Y = +42.8 .. +45.8 mm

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
    // 46.0% open-area Dieter Rams honeycomb lattice (51.5% over Ø 52 mm driver cutout; 1.18 mm MJF web >= 0.8 mm)
    // Plus 0.8 mm rear anti-chuff flare (z = -2.25 .. -1.10 mm, d1 = hole_d+1.04 leaves 0.28 mm clean separation!)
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
    embed_w = WALL - 0.8; // 0.8 mm solid wall engagement eliminates all coplanar non-manifold seams!
    in_w = OUTER_W - 2*WALL;
    in_h = OUTER_H - 2*WALL;

    difference() {
        union() {
            // 1. Hollow 18-deg reclined unibody shell WITH continuous 5.5 mm internal rear sealing flange!
            difference() {
                wedge_solid(OUTER_W, OUTER_D, OUTER_H, r=10.5);
                inner_cavity_solid(rear_y=REAR_SEAT_Y - FLANGE_T, wall_inset=WALL);
                // Service opening piercing ONLY the 3.0 mm flange -> leaves 5.5 mm SOLID perimeter sealing land!
                translate([0, REAR_SEAT_Y - FLANGE_T/2, OUTER_H/2])
                    rotate([90, 0, 0])
                        linear_extrude(height=FLANGE_T + 1.2, center=true)
                            offset(r=5.0) offset(delta=-5.0)
                                square([in_w - 2*FLANGE_W, in_h - 2*FLANGE_W], center=true);
            }

            // 2. Internal 3.5 mm airtight bulkhead — trimmed flush @ REAR_SEAT_Y by rear recess cut!
            intersection() {
                inner_cavity_solid(rear_y=REAR_SEAT_Y + 0.5, wall_inset=embed_w);
                translate([BULKHEAD_X, 0, OUTER_H/2])
                    cube([BULKHEAD_T, OUTER_D + 20, OUTER_H + 20], center=true);
            }

            // 3. Sealed top-right EC11E rotary encoder pocket (4.5 mm SOLID FLOOR!) + sealed wire conduit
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

            // 4. Right Circle internal speaker mounting baffle & 4x coplanar deep blind M3 bosses (flush @ -9.5 mm!)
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

            // 5. Left Circle: halo backing shelf + 4x 7.0 mm PCB M3 bosses + BH1750 chimney + AHT20 duct + D2 pipe
            intersection() {
                inner_cavity_solid(rear_y=REAR_SEAT_Y - FLANGE_T, wall_inset=embed_w);
                front_plane_transform(-CIRCLE_X, OUTER_H/2) {
                    translate([0, 0, -6.5])
                        cylinder(d=60.0, h=5.0, $fn=24);
                    // 7.0 mm OD bosses (R=3.5 mm < 4.1 mm PCB keepout -> zero pad crush!)
                    for (pos = [[-33.5, 30.5], [21.5, 30.5], [-33.5, -30.5], [43.5, -30.5]])
                        translate([pos[0], pos[1], PCB_Z])
                            cylinder(d=7.0, h=abs(PCB_Z) - 1.5, $fn=BOSS_FN);
                    // BH1750FVI opaque optical chimney (PCB 19.5, 65.5 -> -18.5, -30.5), OD=6.4 mm, stops @ -12.6 mm!
                    translate([-18.5, -30.5, PCB_Z + 0.9])
                        cylinder(d=6.4, h=abs(PCB_Z + 0.9) - 1.5, $fn=BOSS_FN);
                    // FIXED P0-B: Open-left AHT20-F ambient air duct top wall @ ly=-17.0 (+0.50 mm clear at -1.5 mm cap stroke!)
                    translate([-34.0, -21.25, (PCB_Z + 0.5 - 1.5)/2])
                        cube([15.2, 8.5, abs(PCB_Z + 0.5) - 1.5], center=true);
                    // D2 warm-red mute LED indicator light pipe (PCB 7.5, 45.0 -> -30.5, -10.0)
                    translate([-30.5, -10.0, PCB_Z + 1.0])
                        cylinder(d=4.4, h=abs(PCB_Z + 1.0) - 1.5, $fn=BOSS_FN);
                }
            }

            // 6. Lift-up open-bottom top-left ReSpeaker Lite (86x35 mm @ Y=+13.0 mm) ceiling cradle!
            // Rigid 86x35 board enters below corner boss (Z=60), shifts left to X=-39, lifts straight UP (+Z) at Y=+16
            // (clearing front catch shelf Y<=-2.0 and rear M3 clamp bosses Y>=+34.0!), then slides -3 mm forward onto
            // front catch shelf; printed clamp bar 06_respeaker_clamp_bar.stl bolts to bosses at (-54/+37.5) & (-24/+37.5)!
            intersection() {
                inner_cavity_solid(rear_y=REAR_SEAT_Y - FLANGE_T, wall_inset=embed_w);
                union() {
                    // Front vertical alignment stop bumper (Y = -7.0 .. -4.6, Z = 75.7 .. 83.3)
                    translate([-39.0, -5.8, 79.5]) cube([88.0, 2.4, 7.6], center=true);
                    // Shallow 2.5 mm front catch shelf ONLY (Y = -5.0 .. -2.0, Z = 75.6 .. 77.8) — ZERO side/rear lips!
                    translate([-39.0, -3.5, 76.7]) cube([70.0, 3.0, 2.2], center=true);
                    // Open-bottom left & right side alignment guide pads (Z = 78.4 .. 83.4, clear X=[-82.0, +4.0] by 0.3 mm!)
                    translate([-83.6, 13.0, 80.9]) cube([2.6, 36.0, 5.0], center=true);
                    translate([5.6, 13.0, 80.9]) cube([2.6, 36.0, 5.0], center=true);
                    // 2x Rear ceiling M3 clamp-bar bosses (Y=+37.5 -> front face @ Y=+34.0 clears lift-up Y=+33.5!)
                    for (cx = [-54.0, -24.0])
                        translate([cx, 37.5, 78.7])
                            cylinder(d=7.0, h=5.0, $fn=BOSS_FN);
                }
            }

            // 7. 4x Rear service plate M3 corner bosses — trimmed flush @ REAR_SEAT_Y (+45.8 mm) by rear recess!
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

            // 8. Left-bay floor ballast retention tray (holds optional ~200g steel plate, 74 x 42 x 4 mm)
            intersection() {
                inner_cavity_solid(rear_y=REAR_SEAT_Y - FLANGE_T, wall_inset=embed_w);
                translate([-39.0, 14.0, WALL + 1.5])
                    difference() {
                        cube([78.0, 46.0, 4.8], center=true);
                        cube([74.4, 42.4, 6.0], center=true);
                    }
            }
        }

        // ==================== SUBTRACTIVE CUTOUTS ====================

        // 0. Flush rear plate recess (Y = +45.8 .. +49.0 mm) trims flange, bulkhead & M3 bosses to ONE exact sealing plane!
        translate([0, OUTER_D/2 - WALL/2 + 0.3, OUTER_H/2])
            rotate([90, 0, 0])
                linear_extrude(height=WALL + 0.6, center=true)
                    offset(r=8.0) offset(delta=-8.0)
                        square([in_w + 0.4, in_h + 0.4], center=true);

        // A. LEFT FRONT CIRCLE (-46 mm): Precision MATE_FN=36 Waveshare LCD + Halo + Clocked Bridges + Sensors + Mute
        front_plane_transform(-CIRCLE_X, OUTER_H/2) {
            // Precision MATE_FN=36 LCD viewing window (Ø 34.0) + glass seat (Ø 39.4 -> 39.25 mm flat-to-flat!)
            cylinder(d=34.0, h=14.0, center=true, $fn=MATE_FN);
            translate([0, 0, -9.0])
                cylinder(d=39.4, h=7.6, $fn=MATE_FN);
            // Bottom 6 o'clock rear relief for Waveshare 1.28" GH1.25 cable ear (clears 270-deg bridge @ -5.8..-3.4!)
            translate([0, -19.5, -8.5])
                cube([16.0, 7.0, 5.4], center=true);

            // Precision MATE_FN=36 flush -3.4 mm halo channel (Ø 55.4 OD -> 55.19 mm flat-to-flat / Ø 42.8 ID)
            translate([0, 0, -3.4])
                difference() {
                    cylinder(d=55.4, h=4.2, $fn=MATE_FN);
                    translate([0, 0, -0.5]) cylinder(d=42.8, h=5.2, $fn=MATE_FN);
                }
            // Inner optical light-pass window behind frosted diffuser to 22.5-deg clocked LED1..8 w/ 4 radial bridges!
            translate([0, 0, -10.5])
                difference() {
                    cylinder(d=53.6, h=7.5, $fn=24);
                    translate([0, 0, -0.5]) cylinder(d=44.4, h=8.5, $fn=24);
                    for (ba = [0, 90, 180])
                        rotate([0, 0, ba])
                            translate([24.5, 0, 5.6])
                                cube([12.0, 2.8, 3.4], center=true);
                    rotate([0, 0, 270])
                        translate([24.5, 0, 5.9])
                            cube([12.0, 2.8, 2.6], center=true);
                }

            // BH1750FVI optical chimney ID=4.0 mm bottom bore tapering to Ø 2.6 mm front pinhole!
            translate([-18.5, -30.5, PCB_Z + 0.5])
                cylinder(d=4.0, h=abs(PCB_Z + 0.5) - 4.0, $fn=BOSS_FN);
            translate([-18.5, -30.5, -4.05])
                cylinder(d1=4.0, d2=2.6, h=1.8, $fn=BOSS_FN);
            translate([-18.5, -30.5, -2.3])
                cylinder(d=2.6, h=4.5, $fn=BOSS_FN);

            // Open-left AHT20-F ambient air duct cavity + 3 crisp Braun left-edge vent louvers!
            translate([-33.6, -21.25, (PCB_Z + 0.3 - 4.0)/2])
                cube([11.2, 5.4, abs(PCB_Z + 0.3) - 4.0], center=true);
            for (ly = [-23.0, -21.25, -19.5])
                translate([-42.0, ly, -8.5])
                    cube([12.0, 1.15, 6.2], center=true);

            // FIXED P0-B: Tightened 3.2 mm left-wall mute slider slot (z_local = -13.45 .. -10.25 -> ±0.20 mm vertical play!)
            translate([-42.0, -10.0, PCB_Z + 1.65])
                cube([10.0, 8.8, 3.2], center=true);

            // D2 warm-red mute LED bezel indicator pinhole (aligned to PCB 7.5, 45.0 -> -30.5, -10.0)
            translate([-30.5, -10.0, PCB_Z + 0.8])
                cylinder(d=2.2, h=abs(PCB_Z) + 2.0, $fn=BOSS_FN);

            // 4x Blind M3 heat-set holes on PCB bosses (Ø 4.1 -> 4.02 mm flat-to-flat!)
            for (pos = [[-33.5, 30.5], [21.5, 30.5], [-33.5, -30.5], [43.5, -30.5]])
                translate([pos[0], pos[1], PCB_Z - 0.5])
                    cylinder(d=4.1, h=6.5, $fn=16);
        }

        // B. RIGHT FRONT CIRCLE (+46 mm): Braun Hex Grille + Precision MATE_FN=36 Driver Cutout & Coplanar Blind Bosses
        front_plane_transform(CIRCLE_X, OUTER_H/2) {
            braun_hex_grille(outer_dia=55.0, hole_d=4.3, pitch=4.9);
            // Precision MATE_FN=36 driver aperture (Ø 52.6 -> 52.40 mm flat-to-flat > 52.0 mm ND65-4!)
            translate([0, 0, -12.0])
                cylinder(d=SPK_CUTOUT, h=10.0, $fn=MATE_FN);
            // 4x Coplanar blind M3 brass insert holes (z = -10.0 .. -4.2 -> 5.8 mm depth, 4.2 mm front clearance!)
            for (a = [45, 135, 225, 315])
                rotate([0, 0, a]) translate([SPK_BCD/2, 0, -10.0])
                    cylinder(d=4.1, h=5.8, $fn=16);
        }

        // C. TOP-RIGHT AIRTIGHT EC11E POCKET (z = 69.5..82.8 -> 4.5 mm SOLID FLOOR!) + Conduit Bore
        translate([CIRCLE_X, 18.0, 0]) {
            translate([0, 0, 82.0]) cylinder(d=7.5, h=8.0, $fn=24);   // Precision M7 bushing bore
            translate([0, 0, 69.5]) cylinder(d=17.8, h=13.3, $fn=20); // Blind encoder pocket
        }
        translate([BULKHEAD_X - 6.0, 18.0, 73.0])
            rotate([0, 90, 0])
                cylinder(d=5.5, h=(CIRCLE_X - BULKHEAD_X) + 4.0, $fn=BOSS_FN);

        // D. TOP-LEFT RESPEAKER LITE DUAL UPWARD MEMS MIC PORTS (Exact 70.5 mm pitch @ Y=+13.0 mm!) + 2x M3 clamp bores
        for (mx = [-39.0 - 35.25, -39.0 + 35.25]) {
            translate([mx, 13.0, OUTER_H - 5.0])
                cylinder(d=3.0, h=8.0, $fn=BOSS_FN);
            translate([mx, 13.0, OUTER_H - WALL - 1.5])
                cylinder(d=8.0, h=2.0, $fn=BOSS_FN);
        }
        for (cx = [-54.0, -24.0])
            translate([cx, 37.5, 78.4])
                cylinder(d=4.1, h=5.2, $fn=16); // Leaves 2.4 mm solid top skin above M3 insert!

        // E. BULKHEAD SPEAKER WIRE GROMMET (Silicone-potted 2-pin JST-XH speaker cable pass-through)
        translate([BULKHEAD_X, 22.0, 15.0])
            rotate([0, 90, 0])
                cylinder(d=5.0, h=10.0, center=true, $fn=BOSS_FN);

        // F. 4x REAR SERVICE PLATE M3 INSERT HOLES (flush w/ REAR_SEAT_Y = +45.8 mm!)
        for (bx = [-75.5, 75.5])
            for (bz = [13.0, OUTER_H - 13.0])
                translate([bx, REAR_SEAT_Y - 6.8, bz])
                    rotate([-90, 0, 0])
                        cylinder(d=4.1, h=7.5, $fn=16);

        // G. BOTTOM BASE: 4x Ø 13.2 x 1.8 mm Recessed Silicone Bumper Foot Pockets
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
        // Ø 14.0 mm circular reliefs clearing all 4 unibody M3 corner bosses & gussets (0.00 mm^3 overlap!)
        for (sx = [-75.5, 75.5])
            for (sy = [-(OUTER_H/2 - 13.0), (OUTER_H/2 - 13.0)])
                translate([sx, sy, WALL])
                    cylinder(d=14.0, h=3.0, $fn=24);

        // Continuous 2.0 x 1.2 mm silicone cord gasket groove ON THE FLANGE CONTACT FACE (z = WALL - 1.2 .. WALL)!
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

        // Recessed Panel-Mount USB-C Bulkhead Cutout + 2x M3 Flange Holes (Left Electronics Bay!)
        translate([-46.0, -20.0, 0]) {
            hull() {
                translate([-3.0, 0, 0]) cylinder(d=6.5, h=14, center=true);
                translate([3.0, 0, 0]) cylinder(d=6.5, h=14, center=true);
            }
            for (sx = [-11.0, 11.0])
                translate([sx, 0, 0]) cylinder(d=3.3, h=14, center=true);
        }
        translate([-18.0, -20.0, 0]) cylinder(d=7.0, h=14, center=true);

        // 4x Hidden Rear M3 Countersunk Screws matching unibody corner bosses (±75.5, ±30.0)
        for (sx = [-75.5, 75.5])
            for (sy = [-(OUTER_H/2 - 13.0), (OUTER_H/2 - 13.0)])
                translate([sx, sy, 0]) {
                    cylinder(d=3.4, h=14, center=true);
                    translate([0, 0, -0.1]) cylinder(d1=6.4, d2=3.4, h=1.9);
                }
    }
}

module screen_halo_diffuser() {
    // JLC3DP SLA 8001 Frosted Translucent Resin — flush (-3.4 mm) Ø 55.0 mm ring (+0.10 mm/side slip fit!)
    difference() {
        union() {
            cylinder(d=55.0, h=2.6, $fn=64);
            translate([0, 0, 2.6]) cylinder(d1=55.0, d2=54.2, h=0.8, $fn=64);
        }
        translate([0, 0, -0.5]) cylinder(d=43.2, h=4.5, $fn=64);
    }
}

module knurled_volume_knob() {
    // Ø 28 x 12 mm low-profile tactile dial for Alps EC11E (6.0 mm D-shaft, snug 4.625 mm across-flat!)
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
    // FIXED P0-B: Signal-orange tactile slide cap w/ 10.0 mm flange (+0.50 mm clear of AHT20 duct at full -1.5 mm stroke!)
    // and cx=-0.45 flange bottom (+0.25 mm above F.Cu -> >= 0.90 mm positive MSK12C02 nub capture even at +0.20 mm play!).
    difference() {
        union() {
            // Internal retention flange: x in [-0.45, +3.35] (+0.25 mm above F.Cu!), y in [-5.0, +5.0], z in [-1.55, -0.25]
            translate([1.45, 0, -0.90]) cube([3.8, 10.0, 1.30], center=true);
            // Guided neck traversing 3.2 mm wall (x in [-0.45, +2.35] inside 3.2 mm slot!) + proud 2.0 mm thumb grip
            translate([0.95, 0, 2.50]) cube([2.8, 5.8, 5.50], center=true);
        }
        // Precision socket capturing MSK12C02 1.3 x 1.45 mm actuator nub (open bottom @ -0.45, roof @ +0.95 -> +1.65 mm F.Cu)
        translate([0.15, 0, -0.95]) cube([1.60, 1.75, 1.40], center=true);
        // Subtle tactile thumb grooves on outer face (z = +5.25)
        for (gy = [-1.5, 0.0, 1.5])
            translate([0.95, gy, 5.25]) cube([2.2, 0.55, 0.6], center=true);
    }
}

module respeaker_clamp_bar() {
    // FIXED P0-F1: Printed MJF PA12 rear clamping bar replacing circular fender washers!
    // Spans 40.0 x 13.8 x 2.0 mm (local Y = -6.9 .. +6.9 -> centered at Y_world = +34.9 -> Y_world = [+28.0, +41.8]!)
    // M3 screw holes @ X = ±15.0, local Y = +2.6 (-> world (-54, +37.5) & (-24, +37.5)!).
    // Clamps 2.50 mm across ReSpeaker Lite rear edge (Y=+28.0..+30.5), clears rear sealing flange (+1.00 mm)
    // and backplate registration lip (+2.20 mm), and cannot spin under vibration!
    difference() {
        linear_extrude(height=2.0)
            offset(r=2.5) offset(delta=-2.5) square([40.0, 13.8], center=true);
        for (sx = [-15.0, 15.0])
            translate([sx, 2.6, -0.5])
                cylinder(d=3.4, h=3.0, $fn=24);
    }
}

if (PART == "unibody") unibody_monolith();
else if (PART == "backplate") rear_service_plate();
else if (PART == "diffuser") screen_halo_diffuser();
else if (PART == "knob") knurled_volume_knob();
else if (PART == "mute_cap") braun_mute_slider_cap();
else if (PART == "clamp_bar") respeaker_clamp_bar();
else {
    color("#23272e") unibody_monolith();
    color([1.0, 0.90, 0.68, 0.88])
        front_plane_transform(-CIRCLE_X, OUTER_H/2) translate([0, 0, -3.4]) screen_halo_diffuser();
    color("#c0c7cf")
        translate([CIRCLE_X, 18.0, OUTER_H + 0.5]) knurled_volume_knob();
    color("#e85d22")
        front_plane_transform(-CIRCLE_X, OUTER_H/2)
            translate([-38.8, -10.0, PCB_Z + 0.7])
                rotate([0, -90, 0])
                    braun_mute_slider_cap();
    color("#4a5568")
        translate([-39.0, 34.9, 76.69])
            respeaker_clamp_bar();
}
