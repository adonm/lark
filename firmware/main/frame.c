#include "frame.h"

#include "lark_fw_blood.h"

void frame_union(frame_bounds_t *dirty, frame_rect_t r)
{
    if (!dirty) return;
    int32_t b[4] = { dirty->x0, dirty->y0, dirty->x1, dirty->y1 };
    lark_fw_frame_union(b, 4, r.x, r.y, r.w, r.h);
    dirty->x0 = b[0];
    dirty->y0 = b[1];
    dirty->x1 = b[2];
    dirty->y1 = b[3];
}

bool frame_copy_strip(uint16_t *dst, const uint16_t *fb, frame_bounds_t area, int y, int rows)
{
    if (!dst || !fb || rows <= 0 || area.x0 < 0 || area.x0 >= area.x1 || area.x1 > FRAME_WIDTH ||
        area.y0 < 0 || y < area.y0 || y >= area.y1 || rows > area.y1 - y || area.y1 > FRAME_HEIGHT) {
        return false;
    }
    size_t width = (size_t)(area.x1 - area.x0);
    return lark_fw_frame_copy_strip(dst, (size_t)rows * width, fb, FRAME_PIXELS,
                                    area.x0, area.y0, area.x1, area.y1, y, rows);
}
