cmake_minimum_required(VERSION 3.16)

set(PROJECT_VER "0.38.0")
set(LARK_BOARD "vocat" CACHE STRING "Board target (vocat|kallsup)")
if(NOT LARK_BOARD STREQUAL "vocat" AND NOT LARK_BOARD STREQUAL "kallsup")
    message(FATAL_ERROR "Unsupported LARK_BOARD='${LARK_BOARD}' (expected 'vocat' or 'kallsup')")
endif()

set(EXTRA_COMPONENT_DIRS "${CMAKE_CURRENT_LIST_DIR}/boards/${LARK_BOARD}/board_bsp")
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(lark)

if(LARK_BOARD STREQUAL "vocat")
    # espressif/esp_vocat_noglib 1.1.0 leaves disp_indev_touch and tp outside the
    # BSP_CONFIG_NO_GRAPHIC_LIB == 0 guard in src/bsp_display.c.
    idf_component_get_property(vocat_lib espressif__esp_vocat_noglib COMPONENT_LIB)
    target_compile_options(${vocat_lib} PRIVATE -Dlv_indev_t=void -Wno-unused-variable)
endif()
