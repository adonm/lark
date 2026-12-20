#pragma once

#include <stdint.h>

#include "esp_err.h"
#include "proto.h"

esp_err_t peripherals_start(void);
uint8_t peripherals_hello_flags(void);
void peripherals_set_led(const lark_led_t *led);
void peripherals_poll_sensors(lark_sensors_t *out);
