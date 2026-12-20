#include <assert.h>
#include <stdio.h>

#include "touch_gesture.h"

static void expect(touch_event_t event, touch_event_kind_t kind, uint16_t x, uint16_t y)
{
    assert(event.kind == kind);
    if (kind != TOUCH_NONE) assert(event.x == x && event.y == y);
}

int main(void)
{
    touch_gesture_t g = { 0 };
    expect(touch_gesture_update(&g, false, 0, 0), TOUCH_NONE, 0, 0);
    expect(touch_gesture_update(&g, true, 50, 60), TOUCH_PRESS, 50, 60);
    expect(touch_gesture_update(&g, false, 0, 0), TOUCH_NONE, 0, 0);
    expect(touch_gesture_update(&g, false, 0, 0), TOUCH_TAP, 50, 60);
    expect(touch_gesture_update(&g, false, 0, 0), TOUCH_NONE, 0, 0);

    // Small movement (< 10 px Manhattan) and a single missing poll still emit TAP at origin.
    expect(touch_gesture_update(&g, true, 50, 60), TOUCH_PRESS, 50, 60);
    expect(touch_gesture_update(&g, true, 54, 55), TOUCH_NONE, 0, 0);
    expect(touch_gesture_update(&g, false, 0, 0), TOUCH_NONE, 0, 0);
    expect(touch_gesture_update(&g, true, 53, 56), TOUCH_NONE, 0, 0);
    expect(touch_gesture_update(&g, false, 0, 0), TOUCH_NONE, 0, 0);
    expect(touch_gesture_update(&g, false, 0, 0), TOUCH_TAP, 50, 60);

    // Movement >= 10 px Manhattan cancels the tap, even if the finger returns to origin.
    expect(touch_gesture_update(&g, true, 50, 60), TOUCH_PRESS, 50, 60);
    expect(touch_gesture_update(&g, true, 55, 55), TOUCH_NONE, 0, 0);
    expect(touch_gesture_update(&g, false, 0, 0), TOUCH_NONE, 0, 0);
    expect(touch_gesture_update(&g, true, 50, 60), TOUCH_NONE, 0, 0);
    expect(touch_gesture_update(&g, false, 0, 0), TOUCH_NONE, 0, 0);
    expect(touch_gesture_update(&g, false, 0, 0), TOUCH_NONE, 0, 0);

    // Subsequent clean tap works normally after a cancelled slide.
    expect(touch_gesture_update(&g, true, 70, 80), TOUCH_PRESS, 70, 80);
    expect(touch_gesture_update(&g, false, 0, 0), TOUCH_NONE, 0, 0);
    expect(touch_gesture_update(&g, false, 0, 0), TOUCH_TAP, 70, 80);

    puts("PASS touch: tap origin, 10 px movement filter, release debounce");
}
