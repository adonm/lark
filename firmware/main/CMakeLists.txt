idf_component_register(
    SRCS "main.c" "wifi.c" "display.c" "gfx.c" "frame.c" "audio.c"
         "touch_gesture.c" "power.c" "peripherals.c" "telemetry.c" "media.c"
         "net_client.c" "net_transport.c" "ota_server.c"
    INCLUDE_DIRS "." "blood_gen"
    PRIV_REQUIRES app_update board_bsp esp_app_format esp_driver_gpio esp_driver_i2c
                  esp_event esp_http_server esp_lcd esp_netif esp_pm esp_timer
                  esp_wifi lwip nvs_flash
)

target_compile_options(${COMPONENT_LIB} PRIVATE -Wall -Wextra -Werror=return-type -Wno-unused-parameter)

set(LARK_BLOOD_LIB "${CMAKE_CURRENT_LIST_DIR}/blood_gen/liblark_fw.a")
if(NOT EXISTS "${LARK_BLOOD_LIB}")
    message(FATAL_ERROR "Missing native Xtensa Blood firmware archive: ${LARK_BLOOD_LIB}. Run `lark fw blood` first.")
endif()
message(STATUS "Linking native Xtensa Blood firmware archive: ${LARK_BLOOD_LIB}")
add_prebuilt_library(lark_blood_fw "${LARK_BLOOD_LIB}")
target_link_libraries(${COMPONENT_LIB} PRIVATE lark_blood_fw)
