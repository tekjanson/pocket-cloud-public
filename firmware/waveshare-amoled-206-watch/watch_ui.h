#pragma once
// Banded anti-aliased renderer for Waveshare ESP32-C6-Touch-AMOLED-2.06 (CO5300 410x502).
// Every QSPI flush uses x=0, w=410 (even), y0 (even), h (even) to avoid CO5300 CASET/PASET
// odd-coordinate black-stripe corruption and full-screen clear flicker.

#include <Arduino.h>
#include <Arduino_GFX_Library.h>
#include <math.h>
#include "pin_config.h"
#include "watch_fonts.h"

static constexpr uint16_t rgb565(uint8_t r, uint8_t g, uint8_t b) {
  return (uint16_t)(((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3));
}

// High-contrast luxury AMOLED RGB565 Palette
static constexpr uint16_t UI_BG          = rgb565(0, 0, 0);       // #000000 true black
static constexpr uint16_t UI_AURA_TOP    = rgb565(8, 26, 54);     // midnight blue aura
static constexpr uint16_t UI_AURA_MID    = rgb565(4, 12, 26);     // deep midnight fade
static constexpr uint16_t UI_AURA_GREEN  = rgb565(6, 40, 32);     // emerald power aura
static constexpr uint16_t UI_AURA_INDIGO = rgb565(22, 18, 56);    // media indigo aura

static constexpr uint16_t UI_SURFACE     = rgb565(17, 24, 39);    // #111827
static constexpr uint16_t UI_SURFACE_HI  = rgb565(26, 36, 56);    // #1A2438
static constexpr uint16_t UI_GLASS_TOP   = rgb565(24, 35, 56);    // frosted top sheen
static constexpr uint16_t UI_GLASS_BOT   = rgb565(13, 19, 32);    // frosted bottom depth
static constexpr uint16_t UI_GLASS_RIM   = rgb565(56, 78, 112);   // specular edge rim
static constexpr uint16_t UI_TRACK       = rgb565(28, 38, 54);    // circular gauge track
static constexpr uint16_t UI_NAV_ACTIVE  = rgb565(30, 58, 95);    // #1E3A5F
static constexpr uint16_t UI_BORDER      = rgb565(36, 52, 77);    // #24344D

static constexpr uint16_t UI_SKY         = rgb565(56, 189, 248);  // #38BDF8
static constexpr uint16_t UI_SKY_DARK    = rgb565(12, 74, 110);   // #0C4A6E
static constexpr uint16_t UI_SKY_BTN     = rgb565(2, 132, 199);   // #0284C7
static constexpr uint16_t UI_GREEN       = rgb565(34, 197, 94);   // #22C55E
static constexpr uint16_t UI_GREEN_DARK  = rgb565(11, 59, 36);    // #0B3B24
static constexpr uint16_t UI_TEAL        = rgb565(45, 212, 191);  // #2DD4BF
static constexpr uint16_t UI_TEAL_DARK   = rgb565(13, 61, 59);    // #0D3D3B
static constexpr uint16_t UI_AMBER       = rgb565(245, 158, 11);  // #F59E0B
static constexpr uint16_t UI_AMBER_DARK  = rgb565(69, 39, 8);     // #452708
static constexpr uint16_t UI_CORAL       = rgb565(251, 113, 133); // #FB7185
static constexpr uint16_t UI_CORAL_DARK  = rgb565(76, 17, 34);    // #4C1122
static constexpr uint16_t UI_INDIGO      = rgb565(99, 102, 241);  // #6366F1
static constexpr uint16_t UI_INDIGO_DARK = rgb565(30, 27, 75);    // #1E1B4B
static constexpr uint16_t UI_PURPLE      = rgb565(168, 85, 247);  // #A855F7
static constexpr uint16_t UI_PURPLE_DARK = rgb565(46, 16, 101);   // #2E1065
static constexpr uint16_t UI_RED         = rgb565(239, 68, 68);   // #EF4444
static constexpr uint16_t UI_RED_DARK    = rgb565(69, 10, 10);    // #450A0A
static constexpr uint16_t UI_TEXT        = rgb565(248, 250, 252); // #F8FAFC
static constexpr uint16_t UI_MUTED       = rgb565(148, 163, 184); // #94A3B8
static constexpr uint16_t UI_DIM         = rgb565(100, 116, 139); // #64748B

// Curved-corner safe navigation geometry (shared between renderer & touch hitboxes)
static constexpr int16_t NAV_DOCK_X = 56;
static constexpr int16_t NAV_DOCK_Y = 434;
static constexpr int16_t NAV_DOCK_W = 298;
static constexpr int16_t NAV_DOCK_H = 50;
static constexpr int16_t NAV_DOCK_R = 25;

static constexpr int16_t BAND_HEIGHT = 50; // 410*50*2 = 41,000 B static RAM; 502 = 10*50 + 2 (all even!)
static constexpr float UI_PI = 3.14159265f;
static constexpr float UI_TWO_PI = 6.28318530f;

static inline uint16_t blend565(uint16_t bg, uint16_t fg, uint8_t alpha4) {
  if (alpha4 == 0) return bg;
  if (alpha4 >= 15) return fg;
  uint32_t a = alpha4 + 1; // 1..16
  uint32_t inv = 16 - a;
  uint32_t br = (bg >> 11) & 0x1F;
  uint32_t bgc = (bg >> 5) & 0x3F;
  uint32_t bb = bg & 0x1F;
  uint32_t fr = (fg >> 11) & 0x1F;
  uint32_t fgc = (fg >> 5) & 0x3F;
  uint32_t fb = fg & 0x1F;
  uint32_t r = (br * inv + fr * a) >> 4;
  uint32_t g = (bgc * inv + fgc * a) >> 4;
  uint32_t b = (bb * inv + fb * a) >> 4;
  return (uint16_t)((r << 11) | (g << 5) | b);
}

static inline uint16_t lerp565(uint16_t c0, uint16_t c1, float t) {
  if (t <= 0.0f) return c0;
  if (t >= 1.0f) return c1;
  uint32_t a = (uint32_t)lroundf(t * 256.0f);
  uint32_t inv = 256 - a;
  uint32_t r = (((c0 >> 11) & 0x1F) * inv + ((c1 >> 11) & 0x1F) * a) >> 8;
  uint32_t g = (((c0 >> 5) & 0x3F) * inv + ((c1 >> 5) & 0x3F) * a) >> 8;
  uint32_t b = ((c0 & 0x1F) * inv + (c1 & 0x1F) * a) >> 8;
  return (uint16_t)((r << 11) | (g << 5) | b);
}

static inline float clampf(float v, float lo, float hi) {
  return (v < lo) ? lo : ((v > hi) ? hi : v);
}

static inline float sdfRoundRect(float px, float py, float cx, float cy, float hw, float hh, float r) {
  float qx = fabsf(px - cx) - (hw - r);
  float qy = fabsf(py - cy) - (hh - r);
  float mx = (qx > 0.0f) ? qx : 0.0f;
  float my = (qy > 0.0f) ? qy : 0.0f;
  float outside = sqrtf(mx * mx + my * my);
  float inside = (qx > qy) ? qx : qy;
  if (inside > 0.0f) inside = 0.0f;
  return outside + inside - r;
}

static const WatchGlyph *findWatchGlyph(const WatchFont &font, char ch) {
  uint8_t code = (uint8_t)ch;
  int lo = 0;
  int hi = (int)font.glyphCount - 1;
  while (lo <= hi) {
    int mid = (lo + hi) >> 1;
    uint8_t mc = pgm_read_byte(&font.glyphs[mid].code);
    if (mc == code) return &font.glyphs[mid];
    if (mc < code) lo = mid + 1;
    else hi = mid - 1;
  }
  return nullptr;
}

class BandCanvas {
 public:
  static constexpr int16_t WIDTH = LCD_WIDTH;
  static constexpr int16_t MAX_BAND_H = BAND_HEIGHT;

  void beginBand(int16_t y0, int16_t h) {
    bandY_ = y0;
    bandH_ = (h > MAX_BAND_H) ? MAX_BAND_H : h;
  }

  uint16_t *buf() { return s_bandBuf_; }
  int16_t bandY() const { return bandY_; }
  int16_t bandH() const { return bandH_; }

  void clear(uint16_t color) {
    uint32_t total = (uint32_t)WIDTH * (uint32_t)bandH_;
    if (color == 0) {
      memset(s_bandBuf_, 0, total * sizeof(uint16_t));
    } else {
      for (uint32_t i = 0; i < total; i++) s_bandBuf_[i] = color;
    }
  }

  void fillVerticalGradient(int16_t yStart, int16_t yEnd, uint16_t topCol, uint16_t botCol) {
    if (yEnd <= yStart) return;
    int16_t y0 = max<int16_t>(bandY_, yStart);
    int16_t y1 = min<int16_t>(bandY_ + bandH_, yEnd);
    if (y0 >= y1) return;
    float invSpan = 1.0f / (float)(yEnd - yStart);
    for (int16_t py = y0; py < y1; py++) {
      float t = (float)(py - yStart) * invSpan;
      // Smooth ease-out curve for AMOLED midnight glow
      float eased = 1.0f - (1.0f - t) * (1.0f - t);
      uint16_t col = lerp565(topCol, botCol, eased);
      uint16_t *row = &s_bandBuf_[(int32_t)(py - bandY_) * WIDTH];
      for (int16_t px = 0; px < WIDTH; px++) row[px] = col;
    }
  }

  inline void blendPixel(int16_t x, int16_t y, uint16_t color, uint8_t alpha4) {
    if (alpha4 == 0) return;
    if (x < 0 || x >= WIDTH) return;
    int16_t ly = y - bandY_;
    if (ly < 0 || ly >= bandH_) return;
    uint16_t &dst = s_bandBuf_[(int32_t)ly * WIDTH + x];
    dst = blend565(dst, color, alpha4);
  }

  void fillRect(int16_t x, int16_t y, int16_t w, int16_t h, uint16_t color) {
    if (w <= 0 || h <= 0) return;
    int16_t x0 = max<int16_t>(0, x);
    int16_t x1 = min<int16_t>(WIDTH, x + w);
    int16_t y0 = max<int16_t>(bandY_, y);
    int16_t y1 = min<int16_t>(bandY_ + bandH_, y + h);
    if (x0 >= x1 || y0 >= y1) return;
    for (int16_t py = y0; py < y1; py++) {
      uint16_t *row = &s_bandBuf_[(int32_t)(py - bandY_) * WIDTH];
      for (int16_t px = x0; px < x1; px++) row[px] = color;
    }
  }

  void fillRoundRect(int16_t x, int16_t y, int16_t w, int16_t h, int16_t r, uint16_t color) {
    fillRoundRectGrad(x, y, w, h, r, color, color, 0);
  }

  void fillRoundRectGrad(int16_t x, int16_t y, int16_t w, int16_t h, int16_t r,
                         uint16_t topCol, uint16_t botCol, uint16_t rimCol = 0) {
    if (w <= 0 || h <= 0) return;
    if (r < 0) r = 0;
    int16_t maxR = min(w, h) / 2;
    if (r > maxR) r = maxR;

    int16_t y0 = max<int16_t>(bandY_, y);
    int16_t y1 = min<int16_t>(bandY_ + bandH_, y + h);
    if (y0 >= y1) return;
    int16_t x0 = max<int16_t>(0, x);
    int16_t x1 = min<int16_t>(WIDTH, x + w);
    if (x0 >= x1) return;

    int16_t innerTop = y + r;
    int16_t innerBot = y + h - r;
    float cx = x + w * 0.5f;
    float cy = y + h * 0.5f;
    float hw = w * 0.5f;
    float hh = h * 0.5f;
    float rf = (float)r;
    float invH = (h > 1) ? (1.0f / (float)(h - 1)) : 0.0f;
    bool sameCol = (topCol == botCol);

    for (int16_t py = y0; py < y1; py++) {
      uint16_t *row = &s_bandBuf_[(int32_t)(py - bandY_) * WIDTH];
      uint16_t rowCol = sameCol ? topCol : lerp565(topCol, botCol, (float)(py - y) * invH);
      if (py >= innerTop && py < innerBot) {
        for (int16_t px = x0; px < x1; px++) row[px] = rowCol;
        continue;
      }
      int16_t midStart = max<int16_t>(x0, x + r);
      int16_t midEnd = min<int16_t>(x1, x + w - r);
      for (int16_t px = midStart; px < midEnd; px++) row[px] = rowCol;

      float fy = py + 0.5f;
      for (int16_t px = x0; px < min<int16_t>(x1, x + r); px++) {
        float d = sdfRoundRect(px + 0.5f, fy, cx, cy, hw, hh, rf);
        float cov = clampf(0.5f - d, 0.0f, 1.0f);
        if (cov > 0.0f) row[px] = blend565(row[px], rowCol, (uint8_t)lroundf(cov * 15.0f));
      }
      for (int16_t px = max<int16_t>(x0, x + w - r); px < x1; px++) {
        float d = sdfRoundRect(px + 0.5f, fy, cx, cy, hw, hh, rf);
        float cov = clampf(0.5f - d, 0.0f, 1.0f);
        if (cov > 0.0f) row[px] = blend565(row[px], rowCol, (uint8_t)lroundf(cov * 15.0f));
      }
    }

    if (rimCol != 0) {
      drawRoundRect(x, y, w, h, r, rimCol, 1.15f);
    }
  }

  void drawRoundRect(int16_t x, int16_t y, int16_t w, int16_t h, int16_t r, uint16_t color, float thickness = 1.2f) {
    if (w <= 0 || h <= 0) return;
    if (r < 0) r = 0;
    int16_t maxR = min(w, h) / 2;
    if (r > maxR) r = maxR;

    int16_t pad = (int16_t)ceilf(thickness) + 1;
    int16_t y0 = max<int16_t>(bandY_, y - pad);
    int16_t y1 = min<int16_t>(bandY_ + bandH_, y + h + pad);
    if (y0 >= y1) return;
    int16_t x0 = max<int16_t>(0, x - pad);
    int16_t x1 = min<int16_t>(WIDTH, x + w + pad);
    if (x0 >= x1) return;

    float cx = x + w * 0.5f;
    float cy = y + h * 0.5f;
    float hw = w * 0.5f;
    float hh = h * 0.5f;
    float rf = (float)r;
    float halfT = thickness * 0.5f;

    int16_t innerTop = y + r + 1;
    int16_t innerBot = y + h - r - 1;
    int16_t tInt = max<int16_t>(1, (int16_t)lroundf(thickness));

    for (int16_t py = y0; py < y1; py++) {
      uint16_t *row = &s_bandBuf_[(int32_t)(py - bandY_) * WIDTH];
      if (py >= innerTop && py < innerBot) {
        for (int16_t px = max<int16_t>(0, x); px < min<int16_t>(WIDTH, x + tInt); px++) row[px] = color;
        for (int16_t px = max<int16_t>(0, x + w - tInt); px < min<int16_t>(WIDTH, x + w); px++) row[px] = color;
        continue;
      }
      if (py >= y && py < y + tInt) {
        int16_t s = max<int16_t>(x0, x + r + 1);
        int16_t e = min<int16_t>(x1, x + w - r - 1);
        for (int16_t px = s; px < e; px++) row[px] = color;
      } else if (py >= y + h - tInt && py < y + h) {
        int16_t s = max<int16_t>(x0, x + r + 1);
        int16_t e = min<int16_t>(x1, x + w - r - 1);
        for (int16_t px = s; px < e; px++) row[px] = color;
      }
      float fy = py + 0.5f;
      int16_t leftEnd = min<int16_t>(x1, x + r + 2);
      int16_t rightStart = max<int16_t>(x0, x + w - r - 2);
      for (int16_t px = x0; px < leftEnd; px++) {
        float d = fabsf(sdfRoundRect(px + 0.5f, fy, cx, cy, hw, hh, rf) + halfT) - halfT;
        float cov = clampf(0.5f - d, 0.0f, 1.0f);
        if (cov > 0.0f) row[px] = blend565(row[px], color, (uint8_t)lroundf(cov * 15.0f));
      }
      for (int16_t px = rightStart; px < x1; px++) {
        float d = fabsf(sdfRoundRect(px + 0.5f, fy, cx, cy, hw, hh, rf) + halfT) - halfT;
        float cov = clampf(0.5f - d, 0.0f, 1.0f);
        if (cov > 0.0f) row[px] = blend565(row[px], color, (uint8_t)lroundf(cov * 15.0f));
      }
    }
  }

  void fillCircle(float cx, float cy, float r, uint16_t color) {
    fillCircleGrad(cx, cy, r, color, color, 0);
  }

  void fillCircleGrad(float cx, float cy, float r, uint16_t topCol, uint16_t botCol, uint16_t rimCol = 0) {
    int16_t y0 = max<int16_t>(bandY_, (int16_t)floorf(cy - r - 1.5f));
    int16_t y1 = min<int16_t>(bandY_ + bandH_, (int16_t)ceilf(cy + r + 1.5f));
    int16_t x0 = max<int16_t>(0, (int16_t)floorf(cx - r - 1.5f));
    int16_t x1 = min<int16_t>(WIDTH, (int16_t)ceilf(cx + r + 1.5f));
    if (y0 >= y1 || x0 >= x1) return;
    bool sameCol = (topCol == botCol);
    float invD = (r > 0.5f) ? (0.5f / r) : 0.0f;

    for (int16_t py = y0; py < y1; py++) {
      uint16_t *row = &s_bandBuf_[(int32_t)(py - bandY_) * WIDTH];
      float dy = (py + 0.5f) - cy;
      uint16_t fillCol = sameCol ? topCol : lerp565(topCol, botCol, clampf((dy + r) * invD, 0.0f, 1.0f));
      for (int16_t px = x0; px < x1; px++) {
        float dx = (px + 0.5f) - cx;
        float dist = sqrtf(dx * dx + dy * dy);
        float cov = clampf(0.5f - (dist - r), 0.0f, 1.0f);
        if (cov > 0.0f) {
          uint16_t dst = blend565(row[px], fillCol, (uint8_t)lroundf(cov * 15.0f));
          if (rimCol != 0) {
            float rimD = fabsf(dist - (r - 0.8f)) - 0.7f;
            float rimCov = clampf(0.5f - rimD, 0.0f, 1.0f);
            if (rimCov > 0.0f) dst = blend565(dst, rimCol, (uint8_t)lroundf(rimCov * 15.0f));
          }
          row[px] = dst;
        }
      }
    }
  }

  // Band-clipped SDF circular progress ring (starts at 12 o'clock, sweeps clockwise)
  void drawRingGauge(float cx, float cy, float radius, float thickness, float pct01,
                     uint16_t trackCol, uint16_t startCol, uint16_t endCol) {
    pct01 = clampf(pct01, 0.0f, 1.0f);
    float halfT = thickness * 0.5f;
    float outerR = radius + halfT + 1.5f;
    float innerR = max(0.0f, radius - halfT - 1.5f);

    int16_t y0 = max<int16_t>(bandY_, (int16_t)floorf(cy - outerR));
    int16_t y1 = min<int16_t>(bandY_ + bandH_, (int16_t)ceilf(cy + outerR));
    int16_t x0 = max<int16_t>(0, (int16_t)floorf(cx - outerR));
    int16_t x1 = min<int16_t>(WIDTH, (int16_t)ceilf(cx + outerR));
    if (y0 >= y1 || x0 >= x1) return;

    float outerSq = outerR * outerR;
    float innerSq = innerR * innerR;
    float sweep = pct01 * UI_TWO_PI;
    // Start/end rounded cap centers
    float cap0X = cx;
    float cap0Y = cy - radius;
    float endAng = -UI_PI * 0.5f + sweep;
    float cap1X = cx + cosf(endAng) * radius;
    float cap1Y = cy + sinf(endAng) * radius;

    for (int16_t py = y0; py < y1; py++) {
      uint16_t *row = &s_bandBuf_[(int32_t)(py - bandY_) * WIDTH];
      float fy = py + 0.5f;
      float dy = fy - cy;
      float dySq = dy * dy;
      for (int16_t px = x0; px < x1; px++) {
        float fx = px + 0.5f;
        float dx = fx - cx;
        float dSq = dx * dx + dySq;
        if (dSq > outerSq || dSq < innerSq) continue;

        float dist = sqrtf(dSq);
        float ringD = fabsf(dist - radius) - halfT;
        float trackCov = clampf(0.5f - ringD, 0.0f, 1.0f);
        if (trackCov <= 0.0f) continue;

        uint16_t col = blend565(row[px], trackCol, (uint8_t)lroundf(trackCov * 15.0f));
        if (pct01 > 0.005f) {
          float ang = atan2f(dy, dx) + UI_PI * 0.5f; // 0 at 12 o'clock, CW
          if (ang < 0.0f) ang += UI_TWO_PI;
          if (ang <= sweep || pct01 >= 0.999f) {
            float t = (sweep > 0.001f) ? clampf(ang / sweep, 0.0f, 1.0f) : 0.0f;
            uint16_t fgCol = lerp565(startCol, endCol, t);
            col = blend565(col, fgCol, (uint8_t)lroundf(trackCov * 15.0f));
          } else {
            // Smooth rounded endcaps
            float d0 = sqrtf((fx - cap0X) * (fx - cap0X) + (fy - cap0Y) * (fy - cap0Y)) - halfT;
            float d1 = sqrtf((fx - cap1X) * (fx - cap1X) + (fy - cap1Y) * (fy - cap1Y)) - halfT;
            float c0 = clampf(0.5f - d0, 0.0f, 1.0f);
            float c1 = clampf(0.5f - d1, 0.0f, 1.0f);
            if (c0 > 0.0f) col = blend565(col, startCol, (uint8_t)lroundf(c0 * 15.0f));
            if (c1 > 0.0f) col = blend565(col, endCol, (uint8_t)lroundf(c1 * 15.0f));
          }
        }
        row[px] = col;
      }
    }
  }

  // Anti-aliased capsule line segment for crisp vector icons
  void drawLineAA(float x0, float y0, float x1, float y1, float thickness, uint16_t color) {
    float halfT = thickness * 0.5f;
    float pad = halfT + 1.5f;
    int16_t minY = max<int16_t>(bandY_, (int16_t)floorf(min(y0, y1) - pad));
    int16_t maxY = min<int16_t>(bandY_ + bandH_, (int16_t)ceilf(max(y0, y1) + pad));
    int16_t minX = max<int16_t>(0, (int16_t)floorf(min(x0, x1) - pad));
    int16_t maxX = min<int16_t>(WIDTH, (int16_t)ceilf(max(x0, x1) + pad));
    if (minY >= maxY || minX >= maxX) return;

    float vx = x1 - x0;
    float vy = y1 - y0;
    float lenSq = vx * vx + vy * vy;
    float invLenSq = (lenSq > 0.0001f) ? (1.0f / lenSq) : 0.0f;

    for (int16_t py = minY; py < maxY; py++) {
      uint16_t *row = &s_bandBuf_[(int32_t)(py - bandY_) * WIDTH];
      float fy = py + 0.5f;
      for (int16_t px = minX; px < maxX; px++) {
        float fx = px + 0.5f;
        float t = clampf(((fx - x0) * vx + (fy - y0) * vy) * invLenSq, 0.0f, 1.0f);
        float dx = fx - (x0 + vx * t);
        float dy = fy - (y0 + vy * t);
        float d = sqrtf(dx * dx + dy * dy) - halfT;
        float cov = clampf(0.5f - d, 0.0f, 1.0f);
        if (cov > 0.0f) row[px] = blend565(row[px], color, (uint8_t)lroundf(cov * 15.0f));
      }
    }
  }

  void fillTriangle(int16_t x0, int16_t y0, int16_t x1, int16_t y1, int16_t x2, int16_t y2, uint16_t color) {
    int16_t minY = max<int16_t>(bandY_, min(y0, min(y1, y2)));
    int16_t maxY = min<int16_t>(bandY_ + bandH_ - 1, max(y0, max(y1, y2)));
    int16_t minX = max<int16_t>(0, min(x0, min(x1, x2)));
    int16_t maxX = min<int16_t>(WIDTH - 1, max(x0, max(x1, x2)));
    if (minY > maxY || minX > maxX) return;

    auto edge = [](float ax, float ay, float bx, float by, float px, float py) -> float {
      return (px - ax) * (by - ay) - (py - ay) * (bx - ax);
    };
    float area = edge((float)x0, (float)y0, (float)x1, (float)y1, (float)x2, (float)y2);
    if (fabsf(area) < 0.01f) return;
    bool ccw = area > 0.0f;

    for (int16_t py = minY; py <= maxY; py++) {
      uint16_t *row = &s_bandBuf_[(int32_t)(py - bandY_) * WIDTH];
      float fy = py + 0.5f;
      for (int16_t px = minX; px <= maxX; px++) {
        float fx = px + 0.5f;
        float e0 = edge((float)x0, (float)y0, (float)x1, (float)y1, fx, fy);
        float e1 = edge((float)x1, (float)y1, (float)x2, (float)y2, fx, fy);
        float e2 = edge((float)x2, (float)y2, (float)x0, (float)y0, fx, fy);
        bool inside = ccw ? (e0 >= 0 && e1 >= 0 && e2 >= 0) : (e0 <= 0 && e1 <= 0 && e2 <= 0);
        if (inside) row[px] = color;
      }
    }
  }

  void drawBatteryIcon(int16_t x, int16_t y, int pct, bool charging) {
    pct = constrain(pct, 0, 100);
    uint16_t col = charging ? UI_AMBER : (pct <= 20 ? UI_RED : UI_GREEN);
    drawRoundRect(x, y, 22, 12, 3, charging ? UI_AMBER : UI_MUTED, 1.1f);
    fillRect(x + 22, y + 3, 2, 6, charging ? UI_AMBER : UI_MUTED);
    int innerW = ((16 * pct) + 50) / 100;
    if (pct > 0 && innerW < 2) innerW = 2;
    if (innerW > 0) fillRoundRect(x + 3, y + 3, innerW, 6, 1, col);
  }

  static int16_t measureText(const WatchFont &font, const char *str) {
    if (!str) return 0;
    int16_t width = 0;
    for (const char *p = str; *p; p++) {
      const WatchGlyph *g = findWatchGlyph(font, *p);
      if (g) width += pgm_read_byte(&g->xAdvance);
    }
    return width;
  }

  static String truncateText(const WatchFont &font, const String &s, int16_t maxW) {
    if (measureText(font, s.c_str()) <= maxW) return s;
    const String dots = "...";
    int16_t dotsW = measureText(font, dots.c_str());
    int16_t avail = maxW - dotsW;
    if (avail <= 0) return "";
    String out;
    int16_t cur = 0;
    for (size_t i = 0; i < s.length(); i++) {
      const WatchGlyph *g = findWatchGlyph(font, s[i]);
      int16_t adv = g ? pgm_read_byte(&g->xAdvance) : 0;
      if (cur + adv > avail) break;
      out += s[i];
      cur += adv;
    }
    return out + dots;
  }

  void drawText(int16_t x, int16_t yTop, const WatchFont &font, const char *str, uint16_t color) {
    if (!str) return;
    int16_t baseline = yTop + (int16_t)font.ascent;
    if (yTop > bandY_ + bandH_ + 4 || (yTop + (int16_t)font.lineHeight) < bandY_ - 4) return;

    int16_t cursorX = x;
    for (const char *p = str; *p; p++) {
      const WatchGlyph *g = findWatchGlyph(font, *p);
      if (!g) continue;

      uint16_t offset = pgm_read_word(&g->offset);
      uint8_t gw = pgm_read_byte(&g->w);
      uint8_t gh = pgm_read_byte(&g->h);
      int8_t xo = (int8_t)pgm_read_byte(&g->xOffset);
      int8_t yo = (int8_t)pgm_read_byte(&g->yOffset);
      uint8_t xa = pgm_read_byte(&g->xAdvance);

      if (gw > 0 && gh > 0) {
        int16_t gx = cursorX + xo;
        int16_t gy = baseline + yo;
        int16_t rowStart = max<int16_t>(0, bandY_ - gy);
        int16_t rowEnd = min<int16_t>((int16_t)gh, bandY_ + bandH_ - gy);
        for (int16_t r = rowStart; r < rowEnd; r++) {
          int16_t py = gy + r;
          uint16_t *dstRow = &s_bandBuf_[(int32_t)(py - bandY_) * WIDTH];
          int32_t pixelBase = (int32_t)r * gw;
          for (int16_t c = 0; c < gw; c++) {
            int16_t px = gx + c;
            if (px < 0 || px >= WIDTH) continue;
            int32_t pi = pixelBase + c;
            uint8_t packed = pgm_read_byte(&font.bitmap[offset + (pi >> 1)]);
            uint8_t alpha4 = (pi & 1) ? (packed & 0x0F) : (packed >> 4);
            if (alpha4 > 0) {
              dstRow[px] = blend565(dstRow[px], color, alpha4);
            }
          }
        }
      }
      cursorX += xa;
    }
  }

  void drawTextCentered(int16_t x, int16_t y, int16_t w, int16_t h,
                        const WatchFont &font, const char *str, uint16_t color) {
    int16_t tw = measureText(font, str);
    int16_t tx = x + (w - tw) / 2;
    int16_t ty = y + (h - (int16_t)font.ascent) / 2 - (int16_t)(font.descent / 3);
    drawText(tx, ty, font, str, color);
  }

  void drawButton(int16_t x, int16_t y, int16_t w, int16_t h, int16_t r,
                  uint16_t fillColor, uint16_t borderColor, uint16_t textColor,
                  const char *label, const WatchFont &font) {
    fillRoundRectGrad(x, y, w, h, r, lerp565(fillColor, UI_TEXT, 0.08f), fillColor, borderColor);
    drawTextCentered(x, y, w, h, font, label, textColor);
  }

 private:
  int16_t bandY_ = 0;
  int16_t bandH_ = 0;
  static uint16_t s_bandBuf_[WIDTH * MAX_BAND_H];
};

inline uint16_t BandCanvas::s_bandBuf_[BandCanvas::WIDTH * BandCanvas::MAX_BAND_H];

template <typename DrawFn>
static void renderBanded(Arduino_CO5300 *display, DrawFn &&drawScene) {
  static BandCanvas canvas;
  for (int16_t y0 = 0; y0 < LCD_HEIGHT; y0 += BAND_HEIGHT) {
    int16_t h = min<int16_t>(BAND_HEIGHT, LCD_HEIGHT - y0);
    if (h & 1) h -= 1;
    if (h <= 0) break;
    canvas.beginBand(y0, h);
    canvas.clear(UI_BG);
    drawScene(canvas);
    display->draw16bitRGBBitmap(0, y0, canvas.buf(), LCD_WIDTH, h);
  }
}

// =============================================================================
// Vector Icons (Crisp Anti-Aliased Smartwatch Iconography)
// =============================================================================
static inline void drawBoltIcon(BandCanvas &c, float cx, float cy, float s, uint16_t col) {
  c.fillTriangle((int16_t)(cx + 2 * s), (int16_t)(cy - 10 * s),
                 (int16_t)(cx - 6 * s), (int16_t)(cy + 1 * s),
                 (int16_t)(cx + 1 * s), (int16_t)(cy + 1 * s), col);
  c.fillTriangle((int16_t)(cx - 1 * s), (int16_t)(cy - 1 * s),
                 (int16_t)(cx + 6 * s), (int16_t)(cy - 1 * s),
                 (int16_t)(cx - 2 * s), (int16_t)(cy + 10 * s), col);
}

static inline void drawLockIcon(BandCanvas &c, int16_t cx, int16_t cy, uint16_t col) {
  c.drawRoundRect(cx - 8, cy - 11, 16, 14, 7, col, 2.4f);
  c.fillRoundRect(cx - 11, cy - 2, 22, 15, 4, col);
  c.fillCircle(cx, cy + 5, 2.2f, UI_BG);
}

static inline void drawPollyIcon(BandCanvas &c, float cx, float cy, uint16_t col) {
  c.fillCircle(cx, cy, 4.2f, col);
  c.drawRingGauge(cx, cy, 9.5f, 2.2f, 1.0f, col, col, col);
  c.drawRingGauge(cx, cy, 14.5f, 1.6f, 0.72f, UI_BG, col, UI_SKY);
}

static inline void drawZigbeeIcon(BandCanvas &c, float cx, float cy, uint16_t col) {
  c.drawLineAA(cx - 9, cy - 8, cx + 9, cy - 8, 2.6f, col);
  c.drawLineAA(cx + 9, cy - 8, cx - 9, cy + 8, 2.6f, col);
  c.drawLineAA(cx - 9, cy + 8, cx + 9, cy + 8, 2.6f, col);
  c.fillCircle(cx - 9, cy - 8, 2.6f, col);
  c.fillCircle(cx + 9, cy + 8, 2.6f, col);
}

static inline void drawOtaIcon(BandCanvas &c, float cx, float cy, uint16_t col) {
  c.drawLineAA(cx, cy - 11, cx, cy + 5, 2.6f, col);
  c.drawLineAA(cx - 6, cy, cx, cy + 6, 2.6f, col);
  c.drawLineAA(cx + 6, cy, cx, cy + 6, 2.6f, col);
  c.drawLineAA(cx - 10, cy + 10, cx + 10, cy + 10, 2.6f, col);
}

static inline void drawBatteryBigIcon(BandCanvas &c, int16_t cx, int16_t cy, uint16_t col) {
  c.drawRoundRect(cx - 13, cy - 8, 24, 16, 4, col, 2.0f);
  c.fillRect(cx + 11, cy - 3, 3, 6, col);
  drawBoltIcon(c, cx - 1, cy, 0.62f, col);
}

static inline void drawPlayPauseIcon(BandCanvas &c, int16_t cx, int16_t cy, uint16_t col) {
  c.fillTriangle(cx - 12, cy - 10, cx - 12, cy + 10, cx + 1, cy, col);
  c.fillRoundRect(cx + 4, cy - 10, 4, 20, 1, col);
  c.fillRoundRect(cx + 10, cy - 10, 4, 20, 1, col);
}

static inline void drawPrevIcon(BandCanvas &c, int16_t cx, int16_t cy, uint16_t col) {
  c.fillRoundRect(cx - 10, cy - 8, 3, 16, 1, col);
  c.fillTriangle(cx + 9, cy - 8, cx + 9, cy + 8, cx - 5, cy, col);
}

static inline void drawNextIcon(BandCanvas &c, int16_t cx, int16_t cy, uint16_t col) {
  c.fillTriangle(cx - 9, cy - 8, cx - 9, cy + 8, cx + 5, cy, col);
  c.fillRoundRect(cx + 7, cy - 8, 3, 16, 1, col);
}

// Navigation Dock Vector Icons
static inline void drawDockWatchIcon(BandCanvas &c, float cx, float cy, uint16_t col) {
  c.drawRingGauge(cx, cy, 7.5f, 1.8f, 1.0f, col, col, col);
  c.drawLineAA(cx, cy, cx, cy - 4.0f, 1.8f, col);
  c.drawLineAA(cx, cy, cx + 3.5f, cy + 1.5f, 1.8f, col);
}

static inline void drawDockMusicIcon(BandCanvas &c, float cx, float cy, uint16_t col) {
  c.drawLineAA(cx - 3, cy + 5, cx - 3, cy - 6, 1.9f, col);
  c.drawLineAA(cx + 5, cy + 3, cx + 5, cy - 8, 1.9f, col);
  c.drawLineAA(cx - 3, cy - 6, cx + 5, cy - 8, 2.2f, col);
  c.fillCircle(cx - 5.5f, cy + 5.5f, 2.8f, col);
  c.fillCircle(cx + 2.5f, cy + 3.5f, 2.8f, col);
}

static inline void drawDockPocketIcon(BandCanvas &c, int16_t cx, int16_t cy, uint16_t col) {
  c.fillRoundRect(cx - 8, cy - 8, 7, 7, 2, col);
  c.fillRoundRect(cx + 1, cy - 8, 7, 7, 2, col);
  c.fillRoundRect(cx - 8, cy + 1, 7, 7, 2, col);
  c.fillRoundRect(cx + 1, cy + 1, 7, 7, 2, col);
}

static inline void drawDockBellIcon(BandCanvas &c, float cx, float cy, uint16_t col) {
  c.fillCircle(cx, cy - 2, 5.8f, col);
  c.fillRect((int16_t)(cx - 6), (int16_t)(cy - 2), 12, 6, col);
  c.drawLineAA(cx - 8, cy + 4, cx + 8, cy + 4, 2.2f, col);
  c.fillCircle(cx, cy + 7.5f, 2.1f, col);
}

// =============================================================================
// Corner-Safe Shared Chrome (Frosted Status Pill + Iconic Navigation Dock)
// =============================================================================
static inline void drawStatusPill(BandCanvas &c, uint8_t radioMode, bool zigbeeOk,
                                  bool wifiOk, bool bleOk, bool ancsOk, bool mqttOk,
                                  int batteryPct, bool isCharging, bool bleBridgeOk = false) {
  const int16_t px = 76, py = 12, pw = 258, ph = 28;
  c.fillRoundRectGrad(px, py, pw, ph, 14, UI_GLASS_TOP, UI_GLASS_BOT, UI_GLASS_RIM);

  if (radioMode == 1) {
    c.fillCircle(px + 18, py + 14, 3.8f, zigbeeOk ? UI_GREEN : UI_AMBER);
    c.drawText(px + 28, py + 5, FONT_MICRO_14, zigbeeOk ? "ZIGBEE OK" : "PAIRING..",
               zigbeeOk ? UI_GREEN : UI_AMBER);
  } else {
    c.fillCircle(px + 15, py + 14, 3.2f, wifiOk ? UI_GREEN : UI_DIM);
    c.drawText(px + 23, py + 5, FONT_MICRO_14, "W", wifiOk ? UI_TEXT : UI_DIM);

    c.fillCircle(px + 47, py + 14, 3.2f, ancsOk ? UI_GREEN : (bleOk ? UI_SKY : UI_DIM));
    c.drawText(px + 55, py + 5, FONT_MICRO_14, ancsOk ? "ANCS" : "iOS",
               ancsOk ? UI_GREEN : (bleOk ? UI_SKY : UI_DIM));

    if (!mqttOk && bleBridgeOk) {
      c.fillCircle(px + 104, py + 14, 3.2f, UI_SKY);
      c.drawText(px + 112, py + 5, FONT_MICRO_14, "NET", UI_SKY);
    } else {
      c.fillCircle(px + 104, py + 14, 3.2f, mqttOk ? UI_GREEN : UI_DIM);
      c.drawText(px + 112, py + 5, FONT_MICRO_14, "MQTT", mqttOk ? UI_TEXT : UI_DIM);
    }
  }

  if (batteryPct < 0) {
    const char *uStr = "USB";
    int16_t utw = BandCanvas::measureText(FONT_MICRO_14, uStr);
    c.drawText(px + pw - 14 - utw, py + 5, FONT_MICRO_14, uStr, UI_SKY);
  } else {
    char bStr[8];
    snprintf(bStr, sizeof(bStr), "%d%%", constrain(batteryPct, 0, 100));
    int16_t btw = BandCanvas::measureText(FONT_MICRO_14, bStr);
    int16_t rightEdge = px + pw - 12 - btw;
    c.drawText(rightEdge, py + 5, FONT_MICRO_14, bStr, isCharging ? UI_AMBER : UI_TEXT);
    c.drawBatteryIcon(rightEdge - 29, py + 8, batteryPct, isCharging);
    if (isCharging) {
      drawBoltIcon(c, rightEdge - 36, py + 14, 0.55f, UI_AMBER);
    }
  }
}

static inline void drawNavDock(BandCanvas &c, int activeTab) {
  c.fillRoundRectGrad(NAV_DOCK_X, NAV_DOCK_Y, NAV_DOCK_W, NAV_DOCK_H, NAV_DOCK_R,
                      UI_GLASS_TOP, UI_GLASS_BOT, UI_GLASS_RIM);

  const int16_t innerX = NAV_DOCK_X + 3;
  const int16_t tabW = 73;
  for (int i = 0; i < 4; i++) {
    int16_t tx = innerX + i * tabW;
    float cx = tx + tabW * 0.5f;
    float cy = NAV_DOCK_Y + 23.0f;
    bool active = (i == activeTab);
    if (active) {
      c.fillRoundRectGrad(tx + 4, NAV_DOCK_Y + 4, tabW - 8, NAV_DOCK_H - 8, 21,
                          UI_SKY_DARK, UI_NAV_ACTIVE, UI_SKY);
      c.fillCircle(cx, NAV_DOCK_Y + NAV_DOCK_H - 9.0f, 2.0f, UI_SKY);
    }
    uint16_t col = active ? UI_TEXT : UI_MUTED;
    switch (i) {
      case 0: drawDockWatchIcon(c, cx, active ? cy - 2 : cy, col); break;
      case 1: drawDockMusicIcon(c, cx, active ? cy - 2 : cy, col); break;
      case 2: drawDockPocketIcon(c, (int16_t)cx, (int16_t)(active ? cy - 2 : cy), col); break;
      case 3: drawDockBellIcon(c, cx, active ? cy - 2 : cy, col); break;
    }
  }
}
