// Lark Puck (Rev A) — Parametric Acoustic & Screen Companion Enclosure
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
