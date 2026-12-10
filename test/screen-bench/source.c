// Test picture for the screen speed test (test/screen-bench). A plain
// Wayland client: it draws a known picture and changes it on a clock.
//
// Layout (cell = CELL px):
//   top band   four barcode rows of 32 cells: source time (ms, low 32 bits),
//              its inverse, pointer x<<16|y, its inverse; then a flip block
//              that turns black/white on each click or key press.
//   left half  "terminal": light pseudo text on dark, scrolls while moving.
//   right top  dark pseudo text on white, never changes.
//   right low  gradient with a moving disc.
// The clock has two phases of PERIOD ms: moving, then still. While still,
// nothing changes unless input comes.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>
#include <wayland-client.h>
#include "xdg-shell-client-protocol.h"

#define CELL 24
#define NBUF 3

static struct wl_compositor *compositor;
static struct wl_shm *shm;
static struct xdg_wm_base *wm;
static struct wl_seat *seat;
static struct wl_surface *surface;
static struct xdg_toplevel *toplevel;
static int width, height, configured, running = 1;
static long period = 8000;
static int flip, dirty = 1, frame_pending;
static int ptr_x, ptr_y;
static uint32_t *term_tex, *doc_tex, *grad_tex;
static uint32_t *windows[2];
static FILE *switch_log, *pointer_log;
static int invert_screen, last_flip;
static uint64_t pointer_received;
static int term_w, term_h, doc_w, doc_h;

struct buf { struct wl_buffer *b; uint32_t *px; int busy; size_t size; };
static struct buf bufs[NBUF];

static uint64_t now_ms(void) {
  struct timespec ts; clock_gettime(CLOCK_REALTIME, &ts);
  return (uint64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static uint32_t hash(uint32_t x) { x ^= x >> 16; x *= 0x7feb352d; x ^= x >> 15; x *= 0x846ca68b; x ^= x >> 16; return x; }

// A 6x11 glyph made from the char code, with soft edges like antialiased type.
static void glyph(uint32_t *dst, int stride, int gx, int gy, int code, uint32_t fg, uint32_t bg, int maxw, int maxh) {
  uint32_t h = hash(code * 2654435761u + 7);
  for (int y = 0; y < 11; y++) for (int x = 0; x < 6; x++) {
    int px = gx + x, py = gy + y;
    if (px < 0 || py < 0 || px >= maxw || py >= maxh) continue;
    int on = 0;
    if (x < 5 && y > 1 && y < 10) {
      uint32_t bit = hash(h + (uint32_t)(y * 5 + x));
      on = (bit & 3) == 0 ? 2 : ((bit & 7) == 1 ? 1 : 0);
      if (x == 0 || x == 4) on = on && (y & 1) ? 2 : on;
    }
    if (!on) continue;
    uint32_t c = on == 2 ? fg : (((fg & 0xfefefe) >> 1) + ((bg & 0xfefefe) >> 1));
    dst[py * stride + px] = 0xff000000 | c;
  }
}

static void text_block(uint32_t *tex, int w, int h, uint32_t bg, uint32_t fg, uint32_t seed) {
  for (int i = 0; i < w * h; i++) tex[i] = 0xff000000 | bg;
  uint32_t colors[4] = { fg, 0x2a6fdb, 0xc0392b, 0x1e8449 };
  for (int line = 0; line * 14 + 14 <= h; line++) {
    uint32_t r = hash(seed + line * 977);
    int len = 20 + r % (w / 7 - 20 > 0 ? w / 7 - 20 : 1);
    int x = 4 + (r >> 8) % 3 * 14, word = 0;
    uint32_t color = fg;
    for (int i = 0; i < len && x + 7 < w; i++, x += 7) {
      uint32_t c = hash(seed ^ (line * 131 + i));
      if (word <= 0) { word = 2 + c % 9; color = (c >> 12) % 6 == 0 ? colors[1 + (c >> 16) % 3] : fg; if (i) continue; }
      word--;
      glyph(tex, w, x, line * 14 + 2, 33 + c % 94, color, bg, w, h);
    }
  }
}

static void make_textures(void) {
  if (switch_log) {
    // Read the same three text patches from each decoded window in probe.js.
    FILE *refs = fopen(getenv("SCREEN_BENCH_REFS"), "wb");
    if (!refs) { perror("switch references"); exit(1); }
    for (int page = 0; page < 2; page++) {
      free(windows[page]);
      windows[page] = malloc((size_t)width * height * 4);
      if (!windows[page]) { perror("window texture"); exit(1); }
      text_block(windows[page], width, height, page ? 0xfff8ef : 0x192538,
                 page ? 0x242838 : 0xdddfea, page ? 371 : 859);
      for (int patch = 0; patch < 3; patch++) {
        int left = patch * (width - 192) / 3 + 12;
        for (int y = 112; y < 176; y++) for (int x = left; x < left + 192; x++) {
          uint32_t c = windows[page][(size_t)y * width + x];
          int luma = (2991 * ((c >> 16) & 255) + 10064 * ((c >> 8) & 255) + 1016 * (c & 255) + 8192) >> 14;
          fputc(16 + luma, refs);
        }
      }
    }
    fclose(refs);
    return;
  }
  free(term_tex); free(doc_tex); free(grad_tex);
  term_w = width / 2; term_h = height * 3;
  doc_w = width - width / 2; doc_h = height / 2;
  term_tex = malloc((size_t)term_w * term_h * 4);
  doc_tex = malloc((size_t)doc_w * doc_h * 4);
  grad_tex = malloc((size_t)doc_w * (height - doc_h) * 4);
  text_block(term_tex, term_w, term_h, 0x1e1e1e, 0xd4d4d4, 11);
  text_block(doc_tex, doc_w, doc_h, 0xffffff, 0x202020, 99);
  int gh = height - doc_h;
  for (int y = 0; y < gh; y++) for (int x = 0; x < doc_w; x++) {
    int r = 40 + 180 * x / (doc_w ? doc_w : 1), g = 60 + 120 * y / (gh ? gh : 1), b = 160 - 100 * x / (doc_w ? doc_w : 1);
    grad_tex[y * doc_w + x] = 0xff000000 | r << 16 | g << 8 | b;
  }
}

static void barcode_row(uint32_t *px, int row, uint32_t value) {
  for (int bit = 0; bit < 32; bit++) {
    uint32_t c = (value >> (31 - bit)) & 1 ? 0xffffffff : 0xff000000;
    for (int y = row * CELL; y < (row + 1) * CELL && y < height; y++)
      for (int x = bit * CELL; x < (bit + 1) * CELL && x < width; x++) px[y * width + x] = c;
  }
}

static void draw(uint32_t *px, uint64_t t, int slot) {
  long phase_start = (long)(t / period) * period;
  int moving = (t / period) % 2 == 0;
  uint64_t shown = moving ? t : (uint64_t)phase_start;
  int band = CELL * 4 + 8;
  if (switch_log) {
    memcpy(px, windows[slot % 2], (size_t)width * height * 4);
    shown = t;
  }
  // Top band.
  for (int y = 0; y < band && y < height; y++) for (int x = 0; x < width; x++) px[y * width + x] = 0xff303030;
  barcode_row(px, 0, (uint32_t)shown);
  barcode_row(px, 1, ~(uint32_t)shown);
  uint32_t pos = (uint32_t)(ptr_x & 0xffff) << 16 | (uint32_t)(ptr_y & 0xffff);
  barcode_row(px, 2, pos);
  barcode_row(px, 3, ~pos);
  uint32_t fc = (switch_log ? slot % 2 : flip) ? 0xffffffff : 0xff000000;
  for (int y = 0; y < CELL * 4 && y < height; y++) for (int x = 33 * CELL; x < 37 * CELL && x < width; x++) px[y * width + x] = fc;
  if (switch_log) return;
  // Left: scrolling terminal, 60 px per second while moving.
  int scroll = (int)((shown / 16) % (uint64_t)(term_h - height));
  for (int y = band; y < height; y++) memcpy(px + y * width, term_tex + (size_t)(y + scroll) * term_w, (size_t)term_w * 4);
  // Right top: still text.
  for (int y = band; y < doc_h; y++) memcpy(px + y * width + term_w, doc_tex + (size_t)y * doc_w, (size_t)doc_w * 4);
  // Right low: gradient and a disc on a loop.
  int gh = height - doc_h;
  for (int y = 0; y < gh; y++) memcpy(px + (size_t)(doc_h + y) * width + term_w, grad_tex + (size_t)y * doc_w, (size_t)doc_w * 4);
  double a = (double)(shown % 4000) / 4000.0 * 2 * M_PI;
  int cx = term_w + doc_w / 2 + (int)(doc_w * 0.35 * cos(a)), cy = doc_h + gh / 2 + (int)(gh * 0.35 * sin(a)), rad = gh / 8 + 4;
  for (int y = cy - rad; y <= cy + rad; y++) for (int x = cx - rad; x <= cx + rad; x++) {
    if (y < doc_h || y >= height || x < term_w || x >= width) continue;
    if ((x - cx) * (x - cx) + (y - cy) * (y - cy) <= rad * rad) px[y * width + x] = 0xfff1c40f;
  }
  if (invert_screen && flip) {
    for (size_t i = (size_t)band * width; i < (size_t)height * width; ++i) px[i] ^= 0x00ffffff;
  }
}

static void buffer_release(void *data, struct wl_buffer *b) { (void)b; ((struct buf *)data)->busy = 0; }
static const struct wl_buffer_listener buffer_listener = { buffer_release };

static void make_buffers(void) {
  for (int i = 0; i < NBUF; i++) {
    if (bufs[i].b) { wl_buffer_destroy(bufs[i].b); munmap(bufs[i].px, bufs[i].size); }
    size_t size = (size_t)width * height * 4;
    int fd = memfd_create("bench", MFD_CLOEXEC);
    if (fd < 0 || ftruncate(fd, (off_t)size) < 0) { perror("memfd"); exit(1); }
    bufs[i].px = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    struct wl_shm_pool *pool = wl_shm_create_pool(shm, fd, (int)size);
    bufs[i].b = wl_shm_pool_create_buffer(pool, 0, width, height, width * 4, WL_SHM_FORMAT_XRGB8888);
    wl_buffer_add_listener(bufs[i].b, &buffer_listener, &bufs[i]);
    wl_shm_pool_destroy(pool);
    close(fd);
    bufs[i].busy = 0; bufs[i].size = size;
  }
}

static void redraw(void);
static void frame_done(void *data, struct wl_callback *cb, uint32_t time) { (void)data; (void)time; wl_callback_destroy(cb); frame_pending = 0; redraw(); }
static const struct wl_callback_listener frame_listener = { frame_done };

static uint64_t last_shown = UINT64_MAX;
static uint64_t window_started;
static void redraw(void) {
  if (!configured || frame_pending) return;
  uint64_t t = now_ms();
  int moving = (t / period) % 2 == 0;
  uint64_t shown = moving ? t : (uint64_t)(t / period) * period;
  int slot = 0;
  if (switch_log) {
    unsigned phase = t % 12000;
    slot = phase < 6000 ? (int)(phase / 2000) : phase < 8000 ? 3 + (int)((phase - 6000) / 125) : 19;
    shown = (t / 12000) * 20 + slot;
  }
  if (!dirty && shown == last_shown) {
    // Still: wait for input; the main loop polls with a timeout.
    return;
  }
  struct buf *b = NULL;
  for (int i = 0; i < NBUF; i++) if (!bufs[i].busy) { b = &bufs[i]; break; }
  if (!b) return;
  // Damage only what changed, like a real app: the band for input, and the
  // moving parts while the clock moves (the still text never changes).
  int first = last_shown == UINT64_MAX, moved = shown != last_shown;
  if (switch_log && moved) window_started = t;
  draw(b->px, switch_log ? window_started : t, slot);
  last_shown = shown; dirty = 0;
  b->busy = 1;
  wl_surface_attach(surface, b->b, 0, 0);
  int band = CELL * 4 + 8;
  if (first || (switch_log && moved) || (invert_screen && last_flip != flip)) wl_surface_damage_buffer(surface, 0, 0, width, height);
  else {
    wl_surface_damage_buffer(surface, 0, 0, width, band);
    if (moved && !switch_log) {
      wl_surface_damage_buffer(surface, 0, band, term_w, height - band);
      wl_surface_damage_buffer(surface, term_w, doc_h, doc_w, height - doc_h);
    }
  }
  struct wl_callback *cb = wl_surface_frame(surface);
  wl_callback_add_listener(cb, &frame_listener, NULL);
  frame_pending = 1;
  wl_surface_commit(surface);
  last_flip = flip;
  if (pointer_log && pointer_received) {
    fprintf(pointer_log, "%llu %llu %d %d\n", (unsigned long long)pointer_received,
            (unsigned long long)now_ms(), ptr_x, ptr_y);
    fflush(pointer_log);
    pointer_received = 0;
  }
  if (switch_log && moved) { fprintf(switch_log, "%llu %d\n", (unsigned long long)t, slot); fflush(switch_log); }
}

static void xdg_ping(void *d, struct xdg_wm_base *w, uint32_t s) { (void)d; xdg_wm_base_pong(w, s); }
static const struct xdg_wm_base_listener wm_listener = { xdg_ping };
static void surf_configure(void *d, struct xdg_surface *s, uint32_t serial) {
  (void)d; xdg_surface_ack_configure(s, serial);
  if (!configured) { make_textures(); make_buffers(); }
  configured = 1; dirty = 1; redraw();
}
static const struct xdg_surface_listener surf_listener = { surf_configure };
static void top_configure(void *d, struct xdg_toplevel *t, int32_t w, int32_t h, struct wl_array *s) {
  (void)d; (void)t; (void)s;
  if (w > 0 && h > 0 && (w != width || h != height)) {
    width = w; height = h;
    if (configured) { make_textures(); make_buffers(); dirty = 1; }
  }
}
static void top_close(void *d, struct xdg_toplevel *t) { (void)d; (void)t; running = 0; }
static void top_bounds(void *d, struct xdg_toplevel *t, int32_t w, int32_t h) { (void)d; (void)t; (void)w; (void)h; }
static void top_caps(void *d, struct xdg_toplevel *t, struct wl_array *c) { (void)d; (void)t; (void)c; }
static const struct xdg_toplevel_listener top_listener = { top_configure, top_close, top_bounds, top_caps };

static void p_enter(void *d, struct wl_pointer *p, uint32_t s, struct wl_surface *f, wl_fixed_t x, wl_fixed_t y) { (void)d; (void)p; (void)s; (void)f; ptr_x = wl_fixed_to_int(x); ptr_y = wl_fixed_to_int(y); dirty = 1; redraw(); }
static void p_leave(void *d, struct wl_pointer *p, uint32_t s, struct wl_surface *f) { (void)d; (void)p; (void)s; (void)f; }
static void p_motion(void *d, struct wl_pointer *p, uint32_t t, wl_fixed_t x, wl_fixed_t y) {
  (void)d; (void)p; (void)t;
  ptr_x = wl_fixed_to_int(x); ptr_y = wl_fixed_to_int(y);
  if (pointer_log) pointer_received = now_ms();
  dirty = 1; redraw();
}
static void p_button(void *d, struct wl_pointer *p, uint32_t s, uint32_t t, uint32_t b, uint32_t st) { (void)d; (void)p; (void)s; (void)t; (void)b; if (st == WL_POINTER_BUTTON_STATE_PRESSED) { flip = !flip; dirty = 1; redraw(); } }
static void p_axis(void *d, struct wl_pointer *p, uint32_t t, uint32_t a, wl_fixed_t v) { (void)d; (void)p; (void)t; (void)a; (void)v; }
static void p_frame(void *d, struct wl_pointer *p) { (void)d; (void)p; }
static void p_src(void *d, struct wl_pointer *p, uint32_t s) { (void)d; (void)p; (void)s; }
static void p_stop(void *d, struct wl_pointer *p, uint32_t t, uint32_t a) { (void)d; (void)p; (void)t; (void)a; }
static void p_disc(void *d, struct wl_pointer *p, uint32_t a, int32_t v) { (void)d; (void)p; (void)a; (void)v; }
static const struct wl_pointer_listener pointer_listener = { p_enter, p_leave, p_motion, p_button, p_axis, p_frame, p_src, p_stop, p_disc };

static void k_map(void *d, struct wl_keyboard *k, uint32_t f, int32_t fd, uint32_t s) { (void)d; (void)k; (void)f; (void)s; close(fd); }
static void k_enter(void *d, struct wl_keyboard *k, uint32_t s, struct wl_surface *f, struct wl_array *a) { (void)d; (void)k; (void)s; (void)f; (void)a; }
static void k_leave(void *d, struct wl_keyboard *k, uint32_t s, struct wl_surface *f) { (void)d; (void)k; (void)s; (void)f; }
static void k_key(void *d, struct wl_keyboard *k, uint32_t s, uint32_t t, uint32_t key, uint32_t st) { (void)d; (void)k; (void)s; (void)t; (void)key; if (st == WL_KEYBOARD_KEY_STATE_PRESSED) { flip = !flip; dirty = 1; redraw(); } }
static void k_mods(void *d, struct wl_keyboard *k, uint32_t s, uint32_t a, uint32_t b, uint32_t c, uint32_t g) { (void)d; (void)k; (void)s; (void)a; (void)b; (void)c; (void)g; }
static void k_rep(void *d, struct wl_keyboard *k, int32_t r, int32_t dl) { (void)d; (void)k; (void)r; (void)dl; }
static const struct wl_keyboard_listener keyboard_listener = { k_map, k_enter, k_leave, k_key, k_mods, k_rep };

static struct wl_pointer *pointer;
static struct wl_keyboard *keyboard;
static void seat_caps(void *d, struct wl_seat *s, uint32_t caps) {
  (void)d;
  if ((caps & WL_SEAT_CAPABILITY_POINTER) && !pointer) { pointer = wl_seat_get_pointer(s); wl_pointer_add_listener(pointer, &pointer_listener, NULL); }
  if ((caps & WL_SEAT_CAPABILITY_KEYBOARD) && !keyboard) { keyboard = wl_seat_get_keyboard(s); wl_keyboard_add_listener(keyboard, &keyboard_listener, NULL); }
}
static void seat_name(void *d, struct wl_seat *s, const char *n) { (void)d; (void)s; (void)n; }
static const struct wl_seat_listener seat_listener = { seat_caps, seat_name };

static void reg_global(void *d, struct wl_registry *r, uint32_t name, const char *iface, uint32_t ver) {
  (void)d;
  if (!strcmp(iface, wl_compositor_interface.name)) compositor = wl_registry_bind(r, name, &wl_compositor_interface, 4);
  else if (!strcmp(iface, wl_shm_interface.name)) shm = wl_registry_bind(r, name, &wl_shm_interface, 1);
  else if (!strcmp(iface, xdg_wm_base_interface.name)) { wm = wl_registry_bind(r, name, &xdg_wm_base_interface, 1); xdg_wm_base_add_listener(wm, &wm_listener, NULL); }
  else if (!strcmp(iface, wl_seat_interface.name) && !seat) { seat = wl_registry_bind(r, name, &wl_seat_interface, ver < 5 ? ver : 5); wl_seat_add_listener(seat, &seat_listener, NULL); }
}
static void reg_remove(void *d, struct wl_registry *r, uint32_t n) { (void)d; (void)r; (void)n; }
static const struct wl_registry_listener reg_listener = { reg_global, reg_remove };

int main(int argc, char **argv) {
  for (int i = 1; i + 1 < argc; i++) {
    if (!strcmp(argv[i], "--period")) period = atol(argv[++i]);
    else if (!strcmp(argv[i], "--size")) sscanf(argv[++i], "%dx%d", &width, &height);
  }
  invert_screen = getenv("SCREEN_BENCH_INVERT") != NULL;
  if (getenv("SCREEN_BENCH_POINTERS")) {
    pointer_log = fopen(getenv("SCREEN_BENCH_POINTERS"), "w");
    if (!pointer_log) { perror("pointer log"); return 1; }
  }
  if (getenv("SCREEN_BENCH_SWITCHES")) {
    switch_log = fopen(getenv("SCREEN_BENCH_SWITCHES"), "w");
    if (!switch_log) { perror("switch log"); return 1; }
  }
  if (period < 1000) period = 1000;
  if (!width) { width = 1920; height = 1080; }
  struct wl_display *dpy = wl_display_connect(NULL);
  if (!dpy) { fprintf(stderr, "source: no wayland display\n"); return 1; }
  struct wl_registry *reg = wl_display_get_registry(dpy);
  wl_registry_add_listener(reg, &reg_listener, NULL);
  wl_display_roundtrip(dpy);
  if (!compositor || !shm || !wm) { fprintf(stderr, "source: missing globals\n"); return 1; }
  surface = wl_compositor_create_surface(compositor);
  struct xdg_surface *xs = xdg_wm_base_get_xdg_surface(wm, surface);
  xdg_surface_add_listener(xs, &surf_listener, NULL);
  toplevel = xdg_surface_get_toplevel(xs);
  xdg_toplevel_add_listener(toplevel, &top_listener, NULL);
  xdg_toplevel_set_app_id(toplevel, "helm-bench");
  xdg_toplevel_set_title(toplevel, "helm-bench");
  xdg_toplevel_set_fullscreen(toplevel, NULL);
  wl_surface_commit(surface);
  struct pollfd pfd = { wl_display_get_fd(dpy), POLLIN, 0 };
  while (running) {
    while (wl_display_prepare_read(dpy) != 0) wl_display_dispatch_pending(dpy);
    wl_display_flush(dpy);
    // Wake at least every 10 ms so the change from still to moving starts on time.
    int r = poll(&pfd, 1, 10);
    if (r > 0) { if (wl_display_read_events(dpy) < 0) break; } else wl_display_cancel_read(dpy);
    if (r < 0 && errno != EINTR) break;
    if (r > 0 && (pfd.revents & (POLLHUP | POLLERR))) break;
    if (wl_display_dispatch_pending(dpy) < 0) break;
    redraw();
  }
  return 0;
}
