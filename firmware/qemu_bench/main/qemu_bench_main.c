#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "esp_cpu.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "lark_fw_blood.h"

void lark_esp_hal_delay_ms(uint32_t ms) { (void)ms; }
int64_t lark_esp_hal_uptime_us(void) { return esp_timer_get_time(); }

static void put_u16(uint8_t *b, size_t *p, uint16_t v)
{
    b[(*p)++] = (uint8_t)(v & 0xFFu);
    b[(*p)++] = (uint8_t)((v >> 8) & 0xFFu);
}
static void put_u32(uint8_t *b, size_t *p, uint32_t v)
{
    for (int i = 0; i < 4; ++i) b[(*p)++] = (uint8_t)((v >> (i * 8)) & 0xFFu);
}
static void put_u64(uint8_t *b, size_t *p, uint64_t v)
{
    for (int i = 0; i < 8; ++i) b[(*p)++] = (uint8_t)((v >> (i * 8)) & 0xFFu);
}
static void put_str16(uint8_t *b, size_t *p, const char *s)
{
    uint16_t n = (uint16_t)strlen(s);
    put_u16(b, p, n);
    memcpy(b + *p, s, n);
    *p += n;
}

static size_t build_home_ui_wire(uint8_t *buf)
{
    size_t p = 0;
    buf[p++] = 0x55u; /* UI_WIRE_MAGIC */
    buf[p++] = 1u;    /* UI_WIRE_VERSION */
    put_u16(buf, &p, 42u);           /* rev */
    buf[p++] = 2u;                   /* vu_mode = speaking */
    buf[p++] = 32u | 2u;             /* flags: charging | show_intercom */
    buf[p++] = 65u;                  /* volume */
    put_u16(buf, &p, 175u);          /* ticker_speed_px_s */
    put_u16(buf, &p, 200u);          /* ticker_hold_ms */
    put_u64(buf, &p, 0u);            /* ticker_elapsed_ms */
    put_u64(buf, &p, 1767225600000ULL); /* unix_ms */
    put_u64(buf, &p, 28800ULL);      /* tz_offset_secs */
    put_u64(buf, &p, 0ULL);          /* timer_end_ms */
    put_u32(buf, &p, 0u);            /* progress */
    put_u32(buf, &p, 0u);            /* page */
    put_u16(buf, &p, 0u);            /* qr_size */
    put_str16(buf, &p, "home");
    put_str16(buf, &p, "speaking");
    put_str16(buf, &p, "Kitchen");
    put_str16(buf, &p, "22C Sunny");
    put_str16(buf, &p, "sun");
    put_str16(buf, &p, "");          /* timer_label */
    put_str16(buf, &p, "");          /* status_label */
    put_str16(buf, &p, "Setting a ten minute pasta timer for dinner.");
    put_str16(buf, &p, "");          /* title */
    put_str16(buf, &p, "");          /* heading */
    put_str16(buf, &p, "");          /* body */
    put_str16(buf, &p, "");          /* accent */
    put_str16(buf, &p, "");          /* active_id */
    put_str16(buf, &p, "");          /* empty_text */
    put_str16(buf, &p, "");          /* qr_bits_hex */
    put_u16(buf, &p, 0u);            /* n_items */
    put_u16(buf, &p, 0u);            /* n_stats */
    buf[p++] = 84u;                  /* battery_pct */
    return p;
}

static void bench_print(const char *name, uint64_t iters, uint64_t total_cycles, uint64_t checksum)
{
    uint64_t avg = iters ? (total_cycles / iters) : 0;
    printf("BENCH_JSON {\"name\":\"%s\",\"iters\":%" PRIu64 ",\"cycles_per_iter\":%" PRIu64 ",\"checksum\":%" PRIu64 "}\n",
           name, iters, avg, checksum);
    fflush(stdout);
}

void app_main(void)
{
    printf("BENCH_START\n");
    fflush(stdout);
    blood_thread_enter();

    const size_t fb_pixels = 360u * 360u;
    uint16_t *fb = (uint16_t *)heap_caps_calloc(fb_pixels, sizeof(uint16_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!fb) fb = (uint16_t *)calloc(fb_pixels, sizeof(uint16_t));
    if (!fb) {
        printf("BENCH_ERR failed to allocate framebuffer\n");
        printf("QEMU_BENCH_DONE\n");
        fflush(stdout);
        return;
    }

    uint8_t ui_wire[256];
    size_t ui_wire_len = build_home_ui_wire(ui_wire);
    static const char caption[] = "Setting a ten minute pasta timer for dinner.";
    uint8_t vu[12] = { 20, 40, 60, 80, 90, 70, 50, 30, 25, 45, 65, 85 };
    uint16_t dirty[4] = { 0 };
    uint16_t meta[12] = { 0 };

    /* 1. 60 FPS partial animation tick (speaking ticker + 12-bar VU) */
    for (int w = 0; w < 2; ++w) {
        lark_fw_ui_anim_tick(1, (const uint8_t *)caption, sizeof(caption) - 1, 0, 175, 200, (uint64_t)w * 16u, vu, 12, fb, fb_pixels, dirty, 4);
    }
    uint64_t acc = 0;
    uint32_t c0 = esp_cpu_get_cycle_count();
    for (uint64_t i = 0; i < 20; ++i) {
        memset(dirty, 0xFF, sizeof(dirty));
        bool ok = lark_fw_ui_anim_tick(1, (const uint8_t *)caption, sizeof(caption) - 1, 0, 175, 200, i * 16u, vu, 12, fb, fb_pixels, dirty, 4);
        acc += ok ? (uint64_t)(dirty[2] + dirty[3]) : 0u;
    }
    uint32_t c1 = esp_cpu_get_cycle_count();
    bench_print("lark_fw_ui_anim_tick_speaking", 20, (uint64_t)(uint32_t)(c1 - c0), acc);

    /* 2. Full MSG_UI_STATE binary decode + Home screen render */
    lark_fw_ui_render(ui_wire, ui_wire_len, 0, true, vu, 12, -1, true, fb, fb_pixels, meta, 12);
    acc = 0;
    c0 = esp_cpu_get_cycle_count();
    for (uint64_t i = 0; i < 5; ++i) {
        memset(meta, 0, sizeof(meta));
        bool ok = lark_fw_ui_render(ui_wire, ui_wire_len, i * 16u, true, vu, 12, -1, true, fb, fb_pixels, meta, 12);
        acc += ok ? (uint64_t)(meta[2] + meta[3]) : 0u;
    }
    c1 = esp_cpu_get_cycle_count();
    bench_print("lark_fw_ui_render_home_full", 5, (uint64_t)(uint32_t)(c1 - c0), acc);

    /* 3. Layout-only Arena<HitId, HitBox> hit test (tap Stop button on Speaking Home) */
    acc = 0;
    c0 = esp_cpu_get_cycle_count();
    for (uint64_t i = 0; i < 20; ++i) {
        int32_t hit = lark_fw_ui_hit_test(ui_wire, ui_wire_len, 0, true, 180, 286);
        acc += (uint64_t)(hit >= 0 ? hit + 1 : 0);
    }
    c1 = esp_cpu_get_cycle_count();
    bench_print("lark_fw_ui_hit_test", 20, (uint64_t)(uint32_t)(c1 - c0), acc);

    /* 4. Mono-to-stereo audio interleaving (320 frames = 20 ms @ 16 kHz) */
    int16_t mono[320];
    int16_t stereo[640];
    for (int i = 0; i < 320; ++i) mono[i] = (int16_t)((i * 37) - 5000);
    acc = 0;
    c0 = esp_cpu_get_cycle_count();
    for (uint64_t i = 0; i < 200; ++i) {
        uint64_t n = lark_fw_audio_interleave_stereo(mono, 320, stereo, 640);
        acc += n + (uint64_t)(uint16_t)stereo[10];
    }
    c1 = esp_cpu_get_cycle_count();
    bench_print("lark_fw_audio_interleave_stereo_20ms", 200, (uint64_t)(uint32_t)(c1 - c0), acc);

    /* 5. Perceptual 12-bar VU DSP update (320 samples = 20 ms @ 16 kHz) */
    uint8_t smoothed[12] = { 0 };
    acc = 0;
    c0 = esp_cpu_get_cycle_count();
    for (uint64_t i = 0; i < 100; ++i) {
        lark_fw_anim_vu_update(mono, 320, smoothed, 12);
        acc += smoothed[0] + smoothed[11];
    }
    c1 = esp_cpu_get_cycle_count();
    bench_print("lark_fw_anim_vu_update_20ms", 100, (uint64_t)(uint32_t)(c1 - c0), acc);

    /* 6. Dual-mic beamforming + NLMS AEC (320 stereo frames = 20 ms @ 16 kHz) */
    float dsp_state[512];
    lark_fw_audio_dsp_reset(dsp_state, 512);
    int16_t mic_stereo[640];
    int16_t mic_out[320];
    for (int i = 0; i < 640; ++i) mic_stereo[i] = (int16_t)((i * 19) - 4000);
    acc = 0;
    c0 = esp_cpu_get_cycle_count();
    for (uint64_t i = 0; i < 20; ++i) {
        lark_fw_audio_dual_mic_process(mic_stereo, 640, mono, 320, mic_out, 320, dsp_state, 512, true);
        acc += (uint64_t)(uint16_t)mic_out[16];
    }
    c1 = esp_cpu_get_cycle_count();
    bench_print("lark_fw_audio_dual_mic_process_20ms", 20, (uint64_t)(uint32_t)(c1 - c0), acc);

    free(fb);
    blood_thread_leave();
    printf("QEMU_BENCH_DONE\n");
    fflush(stdout);
}
