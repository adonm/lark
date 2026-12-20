// Lark Puck (Rev B) — Twin-Circle Dieter Rams Braun Monolith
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
