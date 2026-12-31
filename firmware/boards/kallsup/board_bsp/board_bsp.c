// Waveshare ESP32-S3-Touch-LCD-1.85C V2 board support package (Lark KALLSUP Rev K).
#include "lark_board.h"

#include <string.h>

#include "driver/ledc.h"
#include "driver/rmt_encoder.h"
#include "driver/rmt_tx.h"
#include "driver/spi_master.h"
#include "esp_check.h"
#include "esp_codec_dev_defaults.h"
#include "esp_lcd_st77916.h"
#include "esp_lcd_touch_cst816s.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static const char *TAG = "kallsup_bsp";

// ---- Shared System I2C (SDA=11, SCL=10, 400 kHz) ---------------------------

static i2c_master_bus_handle_t sys_i2c_bus;
static i2c_master_dev_handle_t tca9554_dev;
static uint8_t tca9554_out_latch = 0xFF;

static esp_err_t tca9554_write_reg(uint8_t reg, uint8_t val)
{
    uint8_t pkt[2] = { reg, val };
    return i2c_master_transmit(tca9554_dev, pkt, sizeof(pkt), 50);
}

static esp_err_t tca9554_init(void)
{
    if (tca9554_dev) return ESP_OK;
    ESP_RETURN_ON_ERROR(bsp_i2c_init(), TAG, "Init sys I2C");
    const i2c_device_config_t cfg = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = KALLSUP_TCA9554_ADDR,
        .scl_speed_hz = 400000,
    };
    ESP_RETURN_ON_ERROR(i2c_master_bus_add_device(sys_i2c_bus, &cfg, &tca9554_dev),
                        TAG, "Add TCA9554 device");
    // P0 (touch RST) and P1 (LCD RST) as outputs, default high (not in reset).
    tca9554_out_latch = 0xFF;
    ESP_RETURN_ON_ERROR(tca9554_write_reg(0x01, tca9554_out_latch), TAG, "TCA9554 output");
    const uint8_t dir_mask = (uint8_t)~((1u << KALLSUP_TCA9554_TOUCH_RST_BIT) |
                                        (1u << KALLSUP_TCA9554_LCD_RST_BIT));
    return tca9554_write_reg(0x03, dir_mask);
}

static esp_err_t tca9554_pulse_reset(uint8_t bit, uint32_t low_ms, uint32_t settle_ms)
{
    ESP_RETURN_ON_ERROR(tca9554_init(), TAG, "Init TCA9554");
    tca9554_out_latch &= (uint8_t)~(1u << bit);
    ESP_RETURN_ON_ERROR(tca9554_write_reg(0x01, tca9554_out_latch), TAG, "RST assert");
    vTaskDelay(pdMS_TO_TICKS(low_ms));
    tca9554_out_latch |= (uint8_t)(1u << bit);
    ESP_RETURN_ON_ERROR(tca9554_write_reg(0x01, tca9554_out_latch), TAG, "RST release");
    vTaskDelay(pdMS_TO_TICKS(settle_ms));
    return ESP_OK;
}

esp_err_t bsp_i2c_init(void)
{
    if (sys_i2c_bus) return ESP_OK;
    const i2c_master_bus_config_t cfg = {
        .i2c_port = BSP_I2C_NUM,
        .sda_io_num = BSP_I2C_SDA,
        .scl_io_num = BSP_I2C_SCL,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    return i2c_new_master_bus(&cfg, &sys_i2c_bus);
}

i2c_master_bus_handle_t bsp_i2c_get_handle(void)
{
    (void)bsp_i2c_init();
    return sys_i2c_bus;
}

esp_err_t bsp_feature_enable(bsp_feature_t feature, bool enable)
{
    if (feature == BSP_FEATURE_SPEAKER) {
        const gpio_config_t pa_cfg = {
            .pin_bit_mask = 1ULL << BSP_POWER_AMP_IO,
            .mode = GPIO_MODE_OUTPUT,
        };
        (void)gpio_config(&pa_cfg);
        return gpio_set_level(BSP_POWER_AMP_IO, enable ? 1 : 0);
    }
    return ESP_OK;
}

// ---- ST77916 QSPI Display + LEDC Backlight (BL=5) --------------------------

static bool bl_ready;

static esp_err_t backlight_init(void)
{
    if (bl_ready) return ESP_OK;
    const ledc_timer_config_t timer = {
        .speed_mode = LEDC_LOW_SPEED_MODE,
        .duty_resolution = LEDC_TIMER_10_BIT,
        .timer_num = LEDC_TIMER_0,
        .freq_hz = 5000,
        .clk_cfg = LEDC_AUTO_CLK,
    };
    const ledc_channel_config_t ch = {
        .gpio_num = BSP_LCD_BACKLIGHT,
        .speed_mode = LEDC_LOW_SPEED_MODE,
        .channel = LEDC_CHANNEL_0,
        .intr_type = LEDC_INTR_DISABLE,
        .timer_sel = LEDC_TIMER_0,
        .duty = 0,
        .hpoint = 0,
    };
    ESP_RETURN_ON_ERROR(ledc_timer_config(&timer), TAG, "BL timer");
    ESP_RETURN_ON_ERROR(ledc_channel_config(&ch), TAG, "BL channel");
    bl_ready = true;
    return ESP_OK;
}

esp_err_t bsp_display_brightness_set(int brightness_percent)
{
    if (!bl_ready) {
        ESP_RETURN_ON_ERROR(backlight_init(), TAG, "Init BL");
    }
    if (brightness_percent < 0) brightness_percent = 0;
    if (brightness_percent > 100) brightness_percent = 100;
    uint32_t duty = (1023u * (uint32_t)brightness_percent) / 100u;
    ESP_RETURN_ON_ERROR(ledc_set_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0, duty), TAG, "BL duty");
    return ledc_update_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0);
}

esp_err_t bsp_display_backlight_on(void) { return bsp_display_brightness_set(100); }
esp_err_t bsp_display_backlight_off(void) { return bsp_display_brightness_set(0); }

esp_err_t bsp_display_new(const bsp_display_config_t *config,
                          esp_lcd_panel_handle_t *ret_panel,
                          esp_lcd_panel_io_handle_t *ret_io)
{
    ESP_RETURN_ON_FALSE(config && ret_panel && ret_io && config->max_transfer_sz > 0,
                        ESP_ERR_INVALID_ARG, TAG, "Invalid display config");
    ESP_RETURN_ON_ERROR(backlight_init(), TAG, "Init BL");
    ESP_RETURN_ON_ERROR(tca9554_pulse_reset(KALLSUP_TCA9554_LCD_RST_BIT, 20, 120),
                        TAG, "LCD TCA9554 reset");

    const spi_bus_config_t buscfg = ST77916_PANEL_BUS_QSPI_CONFIG(
        BSP_LCD_PCLK, BSP_LCD_DATA0, BSP_LCD_DATA1, BSP_LCD_DATA2, BSP_LCD_DATA3,
        config->max_transfer_sz);
    ESP_RETURN_ON_ERROR(spi_bus_initialize(BSP_LCD_SPI_NUM, &buscfg, SPI_DMA_CH_AUTO),
                        TAG, "QSPI bus init");

    const esp_lcd_panel_io_spi_config_t io_cfg = ST77916_PANEL_IO_QSPI_CONFIG(BSP_LCD_CS, NULL, NULL);
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_io_spi((esp_lcd_spi_bus_handle_t)BSP_LCD_SPI_NUM,
                                                 &io_cfg, ret_io),
                        TAG, "ST77916 panel IO");

    st77916_vendor_config_t vendor_cfg = {
        .init_cmds = NULL,
        .init_cmds_size = 0,
        .flags.use_qspi_interface = 1,
    };
    const esp_lcd_panel_dev_config_t panel_cfg = {
        .reset_gpio_num = GPIO_NUM_NC,
        .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB,
        .bits_per_pixel = BSP_LCD_BITS_PER_PIXEL,
        .vendor_config = &vendor_cfg,
    };
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_st77916(*ret_io, &panel_cfg, ret_panel),
                        TAG, "ST77916 panel new");
    ESP_RETURN_ON_ERROR(esp_lcd_panel_init(*ret_panel), TAG, "ST77916 panel init");
    ESP_RETURN_ON_ERROR(esp_lcd_panel_invert_color(*ret_panel, true), TAG, "ST77916 invert");
    return ESP_OK;
}

// ---- CST816S Touch (0x15 on I2C_NUM_1, SDA=1, SCL=3, INT=4, RST=TCA9554 P0)

static i2c_master_bus_handle_t touch_i2c_bus;

esp_err_t bsp_touch_new(const bsp_touch_config_t *config, esp_lcd_touch_handle_t *ret_touch)
{
    (void)config;
    ESP_RETURN_ON_FALSE(ret_touch, ESP_ERR_INVALID_ARG, TAG, "NULL touch handle");
    ESP_RETURN_ON_ERROR(tca9554_pulse_reset(KALLSUP_TCA9554_TOUCH_RST_BIT, 10, 50),
                        TAG, "Touch TCA9554 reset");

    if (!touch_i2c_bus) {
        const i2c_master_bus_config_t i2c_cfg = {
            .i2c_port = KALLSUP_TOUCH_I2C_NUM,
            .sda_io_num = KALLSUP_TOUCH_SDA,
            .scl_io_num = KALLSUP_TOUCH_SCL,
            .clk_source = I2C_CLK_SRC_DEFAULT,
            .glitch_ignore_cnt = 7,
            .flags.enable_internal_pullup = true,
        };
        ESP_RETURN_ON_ERROR(i2c_new_master_bus(&i2c_cfg, &touch_i2c_bus), TAG, "Touch I2C init");
    }

    esp_lcd_panel_io_handle_t tp_io = NULL;
    esp_lcd_panel_io_i2c_config_t tp_io_cfg = ESP_LCD_TOUCH_IO_I2C_CST816S_CONFIG();
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_io_i2c(touch_i2c_bus, &tp_io_cfg, &tp_io),
                        TAG, "CST816S panel IO");

    const esp_lcd_touch_config_t tp_cfg = {
        .x_max = BSP_LCD_H_RES,
        .y_max = BSP_LCD_V_RES,
        .rst_gpio_num = GPIO_NUM_NC,
        .int_gpio_num = BSP_LCD_TOUCH_INT,
        .levels = { .reset = 0, .interrupt = 0 },
        .flags = { .swap_xy = false, .mirror_x = false, .mirror_y = false },
    };
    return esp_lcd_touch_new_i2c_cst816s(tp_io, &tp_cfg, ret_touch);
}

// ---- I2S + ES8311 (0x18) + ES7210 (0x40) + NS4150B (PA_CTRL=15) ------------

static i2s_chan_handle_t i2s_tx;
static i2s_chan_handle_t i2s_rx;
static const audio_codec_data_if_t *i2s_data_if;

esp_err_t bsp_audio_init(const i2s_std_config_t *i2s_config)
{
    if (i2s_tx && i2s_rx && i2s_data_if) return ESP_OK;

    i2s_chan_config_t chan_cfg = I2S_CHANNEL_DEFAULT_CONFIG(BSP_I2S_NUM, I2S_ROLE_MASTER);
    chan_cfg.auto_clear = true;
    ESP_RETURN_ON_ERROR(i2s_new_channel(&chan_cfg, &i2s_tx, &i2s_rx), TAG, "I2S channel");

    const i2s_std_config_t def_cfg = {
        .clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(16000),
        .slot_cfg = I2S_STD_PHILIP_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO),
        .gpio_cfg = {
            .mclk = BSP_I2S_MCLK,
            .bclk = BSP_I2S_SCLK,
            .ws = BSP_I2S_LCLK,
            .dout = BSP_I2S_DOUT,
            .din = BSP_I2S_DSIN,
        },
    };
    const i2s_std_config_t *cfg = i2s_config ? i2s_config : &def_cfg;
    ESP_RETURN_ON_ERROR(i2s_channel_init_std_mode(i2s_tx, cfg), TAG, "I2S TX init");
    ESP_RETURN_ON_ERROR(i2s_channel_enable(i2s_tx), TAG, "I2S TX enable");
    ESP_RETURN_ON_ERROR(i2s_channel_init_std_mode(i2s_rx, cfg), TAG, "I2S RX init");
    ESP_RETURN_ON_ERROR(i2s_channel_enable(i2s_rx), TAG, "I2S RX enable");

    audio_codec_i2s_cfg_t codec_i2s = {
        .port = BSP_I2S_NUM,
        .rx_handle = i2s_rx,
        .tx_handle = i2s_tx,
    };
    i2s_data_if = audio_codec_new_i2s_data(&codec_i2s);
    ESP_RETURN_ON_FALSE(i2s_data_if, ESP_ERR_NO_MEM, TAG, "I2S codec data_if");
    return ESP_OK;
}

esp_codec_dev_handle_t bsp_audio_codec_speaker_init(void)
{
    if (!i2s_data_if) {
        if (bsp_i2c_init() != ESP_OK || bsp_audio_init(NULL) != ESP_OK) return NULL;
    }
    (void)bsp_feature_enable(BSP_FEATURE_SPEAKER, true);

    const audio_codec_gpio_if_t *gpio_if = audio_codec_new_gpio();
    audio_codec_i2c_cfg_t i2c_cfg = {
        .port = BSP_I2C_NUM,
        .addr = ES8311_CODEC_DEFAULT_ADDR,
        .bus_handle = bsp_i2c_get_handle(),
    };
    const audio_codec_ctrl_if_t *ctrl_if = audio_codec_new_i2c_ctrl(&i2c_cfg);
    if (!ctrl_if) return NULL;

    es8311_codec_cfg_t codec_cfg = {
        .ctrl_if = ctrl_if,
        .gpio_if = gpio_if,
        .codec_mode = ESP_CODEC_DEV_WORK_MODE_DAC,
        .pa_pin = BSP_POWER_AMP_IO,
        .pa_reverted = false,
        .master_mode = false,
        .hw_gain = { .pa_voltage = 5.0f, .codec_dac_voltage = 3.3f },
    };
    const audio_codec_if_t *dev = es8311_codec_new(&codec_cfg);
    if (!dev) return NULL;

    esp_codec_dev_cfg_t dev_cfg = {
        .dev_type = ESP_CODEC_DEV_TYPE_OUT,
        .codec_if = dev,
        .data_if = i2s_data_if,
    };
    return esp_codec_dev_new(&dev_cfg);
}

esp_codec_dev_handle_t bsp_audio_codec_microphone_init(void)
{
    if (!i2s_data_if) {
        if (bsp_i2c_init() != ESP_OK || bsp_audio_init(NULL) != ESP_OK) return NULL;
    }
    audio_codec_i2c_cfg_t i2c_cfg = {
        .port = BSP_I2C_NUM,
        .addr = ES7210_CODEC_DEFAULT_ADDR,
        .bus_handle = bsp_i2c_get_handle(),
    };
    const audio_codec_ctrl_if_t *ctrl_if = audio_codec_new_i2c_ctrl(&i2c_cfg);
    if (!ctrl_if) return NULL;

    es7210_codec_cfg_t codec_cfg = { .ctrl_if = ctrl_if };
    const audio_codec_if_t *dev = es7210_codec_new(&codec_cfg);
    if (!dev) return NULL;

    esp_codec_dev_cfg_t dev_cfg = {
        .dev_type = ESP_CODEC_DEV_TYPE_IN,
        .codec_if = dev,
        .data_if = i2s_data_if,
    };
    return esp_codec_dev_new(&dev_cfg);
}

// ---- Seesaw I2C Rotary Crown Encoder (0x36 on SDA=11, SCL=10) --------------

enum {
    SEESAW_GPIO_BASE = 0x01,
    SEESAW_GPIO_DIRCLR_BULK = 0x03,
    SEESAW_GPIO_BULK = 0x04,
    SEESAW_GPIO_BULK_SET = 0x05,
    SEESAW_GPIO_PULLENSET = 0x0B,
    SEESAW_ENCODER_BASE = 0x11,
    SEESAW_ENCODER_DELTA = 0x40,
};

static i2c_master_dev_handle_t seesaw_dev;

static esp_err_t seesaw_write_u32(uint8_t mod, uint8_t reg, uint32_t val)
{
    uint8_t pkt[6] = {
        mod, reg,
        (uint8_t)(val >> 24), (uint8_t)(val >> 16),
        (uint8_t)(val >> 8), (uint8_t)val,
    };
    return i2c_master_transmit(seesaw_dev, pkt, sizeof(pkt), 30);
}

static bool seesaw_read_4(uint8_t mod, uint8_t reg, uint8_t out[4])
{
    uint8_t cmd[2] = { mod, reg };
    if (i2c_master_transmit(seesaw_dev, cmd, sizeof(cmd), 20) != ESP_OK) return false;
    // Seesaw MCU needs ~250 us to stage register reply.
    esp_rom_delay_us(300);
    return i2c_master_receive(seesaw_dev, out, 4, 20) == ESP_OK;
}

esp_err_t lark_board_seesaw_init(void)
{
    if (seesaw_dev) return ESP_OK;
    ESP_RETURN_ON_ERROR(bsp_i2c_init(), TAG, "Init I2C for seesaw");
    ESP_RETURN_ON_ERROR(i2c_master_probe(sys_i2c_bus, KALLSUP_SEESAW_ADDR, 40),
                        TAG, "Seesaw 0x36 not found");
    const i2c_device_config_t cfg = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = KALLSUP_SEESAW_ADDR,
        .scl_speed_hz = 400000,
    };
    ESP_RETURN_ON_ERROR(i2c_master_bus_add_device(sys_i2c_bus, &cfg, &seesaw_dev),
                        TAG, "Add seesaw device");
    const uint32_t pin_mask = 1u << KALLSUP_SEESAW_BTN_PIN;
    ESP_RETURN_ON_ERROR(seesaw_write_u32(SEESAW_GPIO_BASE, SEESAW_GPIO_DIRCLR_BULK, pin_mask),
                        TAG, "Seesaw btn input");
    ESP_RETURN_ON_ERROR(seesaw_write_u32(SEESAW_GPIO_BASE, SEESAW_GPIO_PULLENSET, pin_mask),
                        TAG, "Seesaw btn pullup enable");
    ESP_RETURN_ON_ERROR(seesaw_write_u32(SEESAW_GPIO_BASE, SEESAW_GPIO_BULK_SET, pin_mask),
                        TAG, "Seesaw btn pullup high");
    // Drain any initial startup delta.
    uint8_t drain[4];
    (void)seesaw_read_4(SEESAW_ENCODER_BASE, SEESAW_ENCODER_DELTA, drain);
    return ESP_OK;
}

bool lark_board_seesaw_poll(uint8_t delta_raw[4], uint8_t btn_raw[4])
{
    if (!seesaw_dev || !delta_raw || !btn_raw) return false;
    return seesaw_read_4(SEESAW_ENCODER_BASE, SEESAW_ENCODER_DELTA, delta_raw) &&
           seesaw_read_4(SEESAW_GPIO_BASE, SEESAW_GPIO_BULK, btn_raw);
}

// ---- Hardware Mute Slide Switch (GPIO43, pull-up, LOW = muted) -------------

esp_err_t lark_board_mute_init(void)
{
    const gpio_config_t cfg = {
        .pin_bit_mask = 1ULL << KALLSUP_MUTE_GPIO,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    return gpio_config(&cfg);
}

bool lark_board_mute_is_low(void)
{
    return gpio_get_level(KALLSUP_MUTE_GPIO) == 0;
}

// ---- 12-LED SK6812RGBW Warm Halo (GPIO44 via RMT TX) -----------------------

static rmt_channel_handle_t halo_chan;
static rmt_encoder_handle_t halo_enc;

esp_err_t lark_board_halo_init(void)
{
    if (halo_chan && halo_enc) return ESP_OK;
    const rmt_tx_channel_config_t tx_cfg = {
        .gpio_num = KALLSUP_HALO_GPIO,
        .clk_src = RMT_CLK_SRC_DEFAULT,
        .resolution_hz = 10 * 1000 * 1000, // 0.1 us per tick
        .mem_block_symbols = 64,
        .trans_queue_depth = 2,
    };
    ESP_RETURN_ON_ERROR(rmt_new_tx_channel(&tx_cfg, &halo_chan), TAG, "Halo RMT TX");

    // SK6812RGBW bit timings at 10 MHz (0.1 us/tick): T0=0.3/0.9 us, T1=0.6/0.6 us.
    const rmt_bytes_encoder_config_t enc_cfg = {
        .bit0 = { .level0 = 1, .duration0 = 3, .level1 = 0, .duration1 = 9 },
        .bit1 = { .level0 = 1, .duration0 = 6, .level1 = 0, .duration1 = 6 },
        .flags.msb_first = 1,
    };
    ESP_RETURN_ON_ERROR(rmt_new_bytes_encoder(&enc_cfg, &halo_enc), TAG, "Halo RMT encoder");
    ESP_RETURN_ON_ERROR(rmt_enable(halo_chan), TAG, "Halo RMT enable");

    uint8_t blank[KALLSUP_HALO_GRBW_BYTES] = { 0 };
    return lark_board_halo_flush(blank);
}

esp_err_t lark_board_halo_flush(const uint8_t grbw[KALLSUP_HALO_GRBW_BYTES])
{
    if (!halo_chan || !halo_enc || !grbw) return ESP_ERR_INVALID_STATE;
    const rmt_transmit_config_t tx_cfg = { .loop_count = 0 };
    ESP_RETURN_ON_ERROR(rmt_transmit(halo_chan, halo_enc, grbw, KALLSUP_HALO_GRBW_BYTES, &tx_cfg),
                        TAG, "Halo RMT transmit");
    return rmt_tx_wait_all_done(halo_chan, 20);
}
