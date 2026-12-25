// Lark Puck (Rev H) — Zero-Custom-PCB Twin-Circle Braun Monolith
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
