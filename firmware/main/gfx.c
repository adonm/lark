#include "gfx.h"

#include "frame.h"
#include "lark_fw_blood.h"

void gfx_offline(uint16_t *fb)
{
    if (!fb) return;
    lark_fw_gfx_offline(fb, FRAME_PIXELS);
}
