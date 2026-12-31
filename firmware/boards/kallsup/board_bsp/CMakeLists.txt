idf_component_register(
    SRCS "board_bsp.c"
    INCLUDE_DIRS "include"
    REQUIRES driver esp_driver_gpio esp_driver_i2c esp_driver_i2s esp_driver_ledc
             esp_driver_rmt esp_driver_spi esp_lcd
)
