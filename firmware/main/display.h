#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

esp_err_t display_init(void);
void display_set_link(bool connected);
bool display_apply_frame(const uint8_t *data, size_t len);
bool display_apply_ticker(const uint8_t *data, size_t len);
bool display_apply_vu(const uint8_t *data, size_t len);
bool display_apply_ui_state(const uint8_t *data, size_t len);
void display_wake(void);
void display_on_power_source_change(bool plugged_in);
void display_set_brightness(int level);
bool display_is_sleeping(void);
void display_sync_power_save(void);
bool display_inject_tap(uint16_t x, uint16_t y);
void display_copy_fb_chunk(uint16_t *dst, size_t px_off, size_t px_count);
