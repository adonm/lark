#include "display_logic.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>

static void test_full_height_strips(void)
{
    frame_bounds_t area = { 0, 0, FRAME_WIDTH, FRAME_HEIGHT };
    int count = 0, covered = 0, last_rows = 0;
    for (int y = area.y0; y < area.y1; y += last_rows) {
        last_rows = display_strip_rows(area, y, DISPLAY_STRIP_ROWS);
        assert(last_rows > 0 && last_rows <= DISPLAY_STRIP_ROWS);
        covered += last_rows;
        ++count;
    }
    assert(covered == FRAME_HEIGHT);
    assert(count == (FRAME_HEIGHT + DISPLAY_STRIP_ROWS - 1) / DISPLAY_STRIP_ROWS);
}

static void test_partial_area(void)
{
    frame_bounds_t area = { 0, 11, FRAME_WIDTH, FRAME_HEIGHT - 10 };
    int y = area.y0, strips = 0, covered = 0, last = 0;
    while (y < area.y1) {
        int rows = display_strip_rows(area, y, DISPLAY_STRIP_ROWS);
        assert(rows > 0 && rows <= DISPLAY_STRIP_ROWS);
        y += rows;
        covered += rows;
        ++strips;
        last = rows;
    }
    assert(y == area.y1);
    assert(covered == area.y1 - area.y0);
    assert(last == (area.y1 - area.y0) % DISPLAY_STRIP_ROWS);
    assert(strips == (area.y1 - area.y0 + DISPLAY_STRIP_ROWS - 1) / DISPLAY_STRIP_ROWS);
}

static void test_wider_strips(void)
{
    frame_bounds_t area = { 0, 0, FRAME_WIDTH, 240 };
    for (int rows_per_strip = 120; rows_per_strip <= 160; rows_per_strip += 40) {
        int y = area.y0, covered = 0, strips = 0;
        while (y < area.y1) {
            int rows = display_strip_rows(area, y, rows_per_strip);
            assert(rows > 0 && rows <= rows_per_strip);
            y += rows;
            covered += rows;
            ++strips;
        }
        assert(covered == 240);
        assert(strips == (240 + rows_per_strip - 1) / rows_per_strip);
    }
    // Out-of-range starts produce no work.
    assert(display_strip_rows(area, -1, DISPLAY_STRIP_ROWS) == 0);
    assert(display_strip_rows(area, area.y1, DISPLAY_STRIP_ROWS) == 0);
    assert(display_strip_rows(area, 0, 0) == 0);
}

static void test_sleep_policy(void)
{
    // Both edge LARK_MSG_POWER(0) and local dim sleep report sleeping.
    assert(display_level_is_sleeping(0));
    assert(display_level_is_sleeping(DISPLAY_LEVEL_DIM));
    assert(!display_level_is_sleeping(DISPLAY_LEVEL_DIM + 1));
    assert(!display_level_is_sleeping(DISPLAY_LEVEL_BRIGHT));
    assert(!display_level_is_sleeping(100));

    // Offline boards dim after DISPLAY_IDLE_DIM_MS unless busy.
    assert(display_idle_dimmed(false, false, false, 300001, 180001, DISPLAY_IDLE_DIM_MS));
    assert(!display_idle_dimmed(false, false, false, 300000, 180001, DISPLAY_IDLE_DIM_MS));
    assert(!display_idle_dimmed(false, false, true, 300001, 180001, DISPLAY_IDLE_DIM_MS));

    // Wall-powered linked boards stay awake; battery boards sleep while linked and idle.
    assert(!display_idle_dimmed(false, true, false, 300001, 180001, DISPLAY_IDLE_DIM_MS));
    assert(display_idle_dimmed(true, true, false, 300001, 180001, DISPLAY_IDLE_DIM_MS));
    assert(!display_idle_dimmed(true, true, false, 300000, 180001, DISPLAY_IDLE_DIM_MS));
    assert(!display_idle_dimmed(true, true, true, 300001, 180001, DISPLAY_IDLE_DIM_MS));

    // 32-bit millisecond wraparound stays accurate.
    assert(display_idle_dimmed(true, true, false, 10000, 0xffffffffu - 110000u, DISPLAY_IDLE_DIM_MS));
}

static int freed_ids[16];
static int freed_count;

static void tracked_free(void *ptr)
{
    int *id = (int *)ptr;
    assert(freed_count < (int)(sizeof(freed_ids) / sizeof(freed_ids[0])));
    freed_ids[freed_count++] = *id;
    free(id);
}

static int *make_pkt(int id)
{
    int *p = (int *)malloc(sizeof(*p));
    assert(p != NULL);
    *p = id;
    return p;
}

static void test_pkt_queue_fifo_and_full_supersede(void)
{
    display_pkt_queue_t q = { 0 };
    freed_count = 0;

    // 4 partial rects enqueue in strict FIFO order; a 5th partial is freed and rejected.
    for (int i = 1; i <= DISPLAY_PKT_QUEUE_CAP; ++i) {
        assert(display_pkt_queue_push(&q, make_pkt(i), false, tracked_free));
    }
    assert(q.count == DISPLAY_PKT_QUEUE_CAP);
    assert(!display_pkt_queue_push(&q, make_pkt(5), false, tracked_free));
    assert(freed_count == 1 && freed_ids[0] == 5);
    assert(q.count == DISPLAY_PKT_QUEUE_CAP);

    // Pop 2 and push 2 more to exercise ring wraparound.
    int *p1 = (int *)display_pkt_queue_pop(&q);
    int *p2 = (int *)display_pkt_queue_pop(&q);
    assert(p1 && *p1 == 1 && p2 && *p2 == 2);
    free(p1);
    free(p2);
    assert(display_pkt_queue_push(&q, make_pkt(6), false, tracked_free));
    assert(display_pkt_queue_push(&q, make_pkt(7), false, tracked_free));
    assert(q.count == DISPLAY_PKT_QUEUE_CAP);

    // Full-screen frame frees all queued older packets (3, 4, 6, 7) and stores only [100].
    freed_count = 0;
    assert(display_pkt_queue_push(&q, make_pkt(100), true, tracked_free));
    assert(freed_count == 4);
    assert(freed_ids[0] == 3 && freed_ids[1] == 4 && freed_ids[2] == 6 && freed_ids[3] == 7);
    assert(q.count == 1);

    int *pf = (int *)display_pkt_queue_pop(&q);
    assert(pf && *pf == 100);
    free(pf);
    assert(display_pkt_queue_pop(&q) == NULL);

    // Clear frees all remaining queued packets on link change.
    freed_count = 0;
    assert(display_pkt_queue_push(&q, make_pkt(10), false, tracked_free));
    assert(display_pkt_queue_push(&q, make_pkt(11), false, tracked_free));
    display_pkt_queue_clear(&q, tracked_free);
    assert(q.count == 0 && freed_count == 2 && freed_ids[0] == 10 && freed_ids[1] == 11);
}

static void test_dirty_rev_and_reconnect_race(void)
{
    display_state_t st = { 0 };
    uint16_t shown = 0;

    // Connect and apply a valid frame -> publishes shown_rev on blit completion.
    display_state_set_link(&st, true);
    uint32_t gen1 = st.link_gen;
    assert(!st.dirty_has_rev);
    assert(display_state_note_frame(&st, gen1, 42));
    st.dirty_bounds = (frame_bounds_t){ 0, 0, 16, 16 };
    display_blit_plan_t plan = display_state_take_blit(&st);
    assert(display_state_finish_blit(&st, plan, &shown));
    assert(shown == 42);
    assert(!st.dirty_has_rev);

    // Disconnect draws offline screen, then reconnect happens before offline blit completes:
    // dirty_has_rev was cleared by display_set_link, so stale rev 42 must NOT be published.
    display_state_set_link(&st, false);
    assert(!st.dirty_has_rev);
    assert(st.dirty_bounds.x1 == FRAME_WIDTH && st.dirty_bounds.y1 == FRAME_HEIGHT);
    display_state_set_link(&st, true);
    assert(!st.dirty_has_rev);
    display_blit_plan_t offline_plan = display_state_take_blit(&st);
    shown = 0;
    assert(!display_state_finish_blit(&st, offline_plan, &shown));
    assert(shown == 0);

    // In-flight blit interrupted by disconnect + reconnect must not publish the old session's rev.
    uint32_t gen2 = st.link_gen;
    assert(display_state_note_frame(&st, gen2, 77));
    st.dirty_bounds = (frame_bounds_t){ 0, 0, 32, 32 };
    display_blit_plan_t inflight = display_state_take_blit(&st);
    display_state_set_link(&st, false);
    display_state_set_link(&st, true);
    assert(!display_state_finish_blit(&st, inflight, &shown));
    assert(shown == 0);

    // A packet decoded from a previous link generation cannot commit into the new session.
    assert(!display_state_note_frame(&st, gen2, 88));
    assert(!st.dirty_has_rev);

    // A fresh frame on the current link generation commits and publishes cleanly.
    uint32_t gen3 = st.link_gen;
    assert(display_state_note_frame(&st, gen3, 1));
    st.dirty_bounds = (frame_bounds_t){ 0, 0, FRAME_WIDTH, FRAME_HEIGHT };
    display_blit_plan_t fresh = display_state_take_blit(&st);
    assert(display_state_finish_blit(&st, fresh, &shown));
    assert(shown == 1);
}

int main(void)
{
    test_full_height_strips();
    test_partial_area();
    test_wider_strips();
    test_sleep_policy();
    test_pkt_queue_fifo_and_full_supersede();
    test_dirty_rev_and_reconnect_race();
    puts("PASS display strip scheduling, packet queue, dirty rev and sleep policy cover both geometries");
    return 0;
}
