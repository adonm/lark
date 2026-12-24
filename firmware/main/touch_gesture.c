#include "touch_gesture.h"

#include <stdlib.h>

#ifdef LARK_BLOOD_FW
#include "lark_fw_blood.h"
#endif

enum { RELEASE_POLLS = 2, TAP_MAX_MOVE = 10 };

touch_event_t touch_gesture_update(touch_gesture_t *g, bool pressed, uint16_t x, uint16_t y)
{
    if (!g) return (touch_event_t){ 0 };
#ifdef LARK_BLOOD_FW
    uint16_t st[5] = { g->down ? 1u : 0u, g->moved ? 1u : 0u, g->released, g->start_x, g->start_y };
    uint16_t ev[3] = { 0, 0, 0 };
    lark_fw_touch_update(st, 5, pressed, x, y, ev, 3);
    g->down = st[0] != 0;
    g->moved = st[1] != 0;
    g->released = (uint8_t)st[2];
    g->start_x = st[3];
    g->start_y = st[4];
    return (touch_event_t){ (touch_event_kind_t)ev[0], ev[1], ev[2] };
#else
    if (!pressed) {
        // Ignore a single missing poll, as either controller can miss a sample.
        if (!g->down || ++g->released < RELEASE_POLLS) return (touch_event_t){ 0 };
        g->down = false;
        if (g->moved) return (touch_event_t){ 0 };
        return (touch_event_t){ TOUCH_TAP, g->start_x, g->start_y };
    }
    if (!g->down) {
        *g = (touch_gesture_t){ .down = true, .start_x = x, .start_y = y };
        return (touch_event_t){ TOUCH_PRESS, x, y };
    }

    g->released = 0;
    if (abs((int)x - g->start_x) + abs((int)y - g->start_y) >= TAP_MAX_MOVE) g->moved = true;
    return (touch_event_t){ 0 };
#endif
}
