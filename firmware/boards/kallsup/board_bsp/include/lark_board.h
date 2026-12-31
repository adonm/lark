#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "driver/i2s_std.h"
#include "esp_codec_dev.h"
#include "esp_err.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_touch.h"

#define LARK_BOARD_VOCAT 0
#define LARK_BOARD_KALLSUP 1

#define BOARD_NAME "lark-kallsup"
#define BOARD_CHARACTER "Lark"
#define BOARD_ID_PREFIX "kallsup-"
#define BOARD_LCD "ST77916"
#define BOARD_TOUCH "CST816S"
#define BOARD_HAS_BATTERY 1
#define BOARD_HAS_BQ27220 0
#define BOARD_HAS_VOCAT_LED 0
#define BOARD_HAS_VOCAT_BUTTONS 0
#define BOARD_HAS_SEESAW_CROWN 1
#define BOARD_HAS_MUTE_SWITCH 1
#define BOARD_HAS_SK6812_HALO 1
#define BOARD_MIC_GAIN_DB 30.0f
#define BOARD_FRAME_WIDTH 360
#define BOARD_FRAME_HEIGHT 360

// Waveshare ESP32-S3-Touch-LCD-1.85C V2 pinout (Lark KALLSUP Rev K)
#define BSP_I2C_NUM             (I2C_NUM_0)
#define BSP_I2C_SDA             (GPIO_NUM_11)
#define BSP_I2C_SCL             (GPIO_NUM_10)

#define KALLSUP_TCA9554_ADDR          (0x20)
#define KALLSUP_TCA9554_TOUCH_RST_BIT (0u)
#define KALLSUP_TCA9554_LCD_RST_BIT   (1u)

#define BSP_LCD_SPI_NUM         (SPI2_HOST)
#define BSP_LCD_CS              (GPIO_NUM_21)
#define BSP_LCD_PCLK            (GPIO_NUM_40)
#define BSP_LCD_DATA0           (GPIO_NUM_46)
#define BSP_LCD_DATA1           (GPIO_NUM_45)
#define BSP_LCD_DATA2           (GPIO_NUM_42)
#define BSP_LCD_DATA3           (GPIO_NUM_41)
#define BSP_LCD_BACKLIGHT       (GPIO_NUM_5)
#define BSP_LCD_H_RES           (360)
#define BSP_LCD_V_RES           (360)
#define BSP_LCD_BIGENDIAN       (1)
#define BSP_LCD_BITS_PER_PIXEL  (16)

#define KALLSUP_TOUCH_I2C_NUM   (I2C_NUM_1)
#define KALLSUP_TOUCH_SDA       (GPIO_NUM_1)
#define KALLSUP_TOUCH_SCL       (GPIO_NUM_3)
#define BSP_LCD_TOUCH_INT       (GPIO_NUM_4)

#define BSP_I2S_NUM             (I2S_NUM_0)
#define BSP_I2S_MCLK            (GPIO_NUM_2)
#define BSP_I2S_SCLK            (GPIO_NUM_48)
#define BSP_I2S_LCLK            (GPIO_NUM_38)
#define BSP_I2S_DOUT            (GPIO_NUM_47)
#define BSP_I2S_DSIN            (GPIO_NUM_39)
#define BSP_POWER_AMP_IO        (GPIO_NUM_15)

#define KALLSUP_SEESAW_ADDR     (0x36)
#define KALLSUP_SEESAW_BTN_PIN  (24u)
#define KALLSUP_MUTE_GPIO       (GPIO_NUM_43)
#define KALLSUP_HALO_GPIO       (GPIO_NUM_44)
#define KALLSUP_HALO_LED_COUNT  (12u)
#define KALLSUP_HALO_GRBW_BYTES (48u)

typedef enum {
    BSP_FEATURE_LCD,
    BSP_FEATURE_SPEAKER,
    BSP_FEATURE_MIC,
} bsp_feature_t;

typedef struct {
    int max_transfer_sz;
} bsp_display_config_t;

typedef struct {
    void *dummy;
} bsp_touch_config_t;

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t bsp_i2c_init(void);
i2c_master_bus_handle_t bsp_i2c_get_handle(void);
esp_err_t bsp_feature_enable(bsp_feature_t feature, bool enable);

esp_err_t bsp_display_new(const bsp_display_config_t *config,
                          esp_lcd_panel_handle_t *ret_panel,
                          esp_lcd_panel_io_handle_t *ret_io);
esp_err_t bsp_display_brightness_set(int brightness_percent);
esp_err_t bsp_display_backlight_on(void);
esp_err_t bsp_display_backlight_off(void);
esp_err_t bsp_touch_new(const bsp_touch_config_t *config, esp_lcd_touch_handle_t *ret_touch);

esp_err_t bsp_audio_init(const i2s_std_config_t *i2s_config);
esp_codec_dev_handle_t bsp_audio_codec_speaker_init(void);
esp_codec_dev_handle_t bsp_audio_codec_microphone_init(void);

esp_err_t lark_board_seesaw_init(void);
bool lark_board_seesaw_poll(uint8_t delta_raw[4], uint8_t btn_raw[4]);
esp_err_t lark_board_mute_init(void);
bool lark_board_mute_is_low(void);
esp_err_t lark_board_halo_init(void);
esp_err_t lark_board_halo_flush(const uint8_t grbw[KALLSUP_HALO_GRBW_BYTES]);

#ifdef __cplusplus
}
#endif
