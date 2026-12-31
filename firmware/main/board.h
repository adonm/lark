#pragma once

#if defined(__has_include)
#if __has_include("lark_board.h")
#include "lark_board.h"
#endif
#endif

#ifndef BOARD_NAME
#define LARK_BOARD_VOCAT 1
#define LARK_BOARD_KALLSUP 0
#define BOARD_NAME "esp-vocat"
#define BOARD_CHARACTER "Lark"
#define BOARD_ID_PREFIX "vocat-"
#define BOARD_LCD "ST77916"
#define BOARD_TOUCH "CST816S"
#define BOARD_HAS_BATTERY 1
#define BOARD_HAS_BQ27220 1
#define BOARD_HAS_VOCAT_LED 1
#define BOARD_HAS_VOCAT_BUTTONS 1
#define BOARD_HAS_SEESAW_CROWN 0
#define BOARD_HAS_MUTE_SWITCH 0
#define BOARD_HAS_SK6812_HALO 0
#define BOARD_MIC_GAIN_DB 30.0f
#define BOARD_FRAME_WIDTH 360
#define BOARD_FRAME_HEIGHT 360
#endif

enum { FRAME_WIDTH = BOARD_FRAME_WIDTH, FRAME_HEIGHT = BOARD_FRAME_HEIGHT };
