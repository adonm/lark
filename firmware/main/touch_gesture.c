#include "touch_gesture.h"

#include <stdlib.h>

enum { RELEASE_POLLS = 2, TAP_MAX_MOVE = 10 };

touch_event_t touch_gesture_update(touch_gesture_t *g, bool pressed, uint16_t x, uint16_t y)
{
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
}
