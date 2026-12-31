#!/usr/bin/env node
/**
 * Full Pack Nano Banana Rebuilder (shared/cel-sheet/rebuild-pack-nano.mjs).
 *
 * Rebuilds a legacy/defective cel-sheet pack (e.g., cat-milo's old 256x256
 * white-sticker cutout fallback) into a crisp 512x512 4x4 (16-frame)
 * Blink-Nano `arcade-cel-bold` atlas on pure #00FF00 chroma-key green with:
 *   - Stage A: canonical side-profile seed (`seed-raw.png`)
 *   - Stage B: 4x2 sheet A (idle 0-1, walk 2-5, run 6-7)
 *   - Stage C: 4x2 sheet B (run 8-9, attack 10-11, jump 12-13, death 14-15)
 *   - Stage D: flood-fill chroma-key, despill, component cleanup, bottom-center
 *              anchoring, 2048x2048 atlas + schemaVersion 2 manifest + QA sheet
 *
 * Usage:
 *   node shared/cel-sheet/rebuild-pack-nano.mjs --pack cat-milo
 *   node shared/cel-sheet/rebuild-pack-nano.mjs --pack cat-milo --only sheet-a
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CEL_ROOT = path.join(os.homedir(), ".cluster", "data", "cel-sheets");
const VEO_CONFIG_PATH = path.join(os.homedir(), ".cluster", "data", "video-studio", ".veo-config.json");
const IMAGE_MODELS = ["gemini-3.1-flash-image-preview", "gemini-2.5-flash-image"];

const PACK_PROMPTS = {
  "cat-milo": {
    label: "Milo the Theater Cat",
    family: "quadruped",
    template: "quadruped-12",
    subject: "tuxedo alley cat Milo — a sleek, athletic short-haired domestic tuxedo cat with natural narrow feline shoulders, slim graceful legs, expressive pointed ears, long curved tail, charcoal-black coat, crisp white chest bib, four white paws, white tail tip, small pink nose, and warm amber eyes",
    seedPrompt: (subj) => [
      `2D arcade cel-shaded character design of ${subj}.`,
      "Full-body strict side profile facing RIGHT, standing alert with all four paws planted evenly on the ground.",
      "Style: bold comic-book ink linework (#141824 clean dark outer contour), flat vibrant cel shading with crisp 2-tone shadows and subtle rim highlight (Blink the End arcade-cel-bold style).",
      "Proportions: authentic realistic sleek cat anatomy — slender feline neck and shoulders, nimble limbs, flexible curved tail. NOT muscular, NOT bulky, NOT anthropomorphic, NOT gorilla-shouldered.",
      "Background: completely solid flat pure chroma-key neon green #00FF00 everywhere outside the dark ink outline.",
      "STRICT NEGATIVES: NO white sticker border, NO white cutout halo, NO drop shadow, NO ground plane, NO grass, NO text, NO extra props, NO frame border.",
    ].join(" "),
    sheetAPrompt: (subj) => [
      "Create a clean 2D game sprite sheet with EXACTLY 4 columns x 2 rows (8 equal invisible cells) of the EXACT SAME tuxedo cat from the attached reference image.",
      `Character: ${subj}. Keep exact identical head size, fur markings (black coat, white bib, white paws, white tail tip, amber eyes), and bold dark #141824 cel-shaded ink style in all 8 cells.`,
      "CRITICAL: ALL 8 cats face RIGHT in strict side profile, same body scale, centered in their own grid cell with generous empty green margin on all 4 sides. NEVER overlap neighbors.",
      "TOP ROW (left to right):",
      "1. [idle-0] Alert neutral feline standing pose, head slightly up, tail curved gracefully upward.",
      "2. [idle-1] Relaxed breathing inhale pose, head tilted slightly forward, ears perked, tail gently swayed sideways.",
      "3. [walk-0] Classic feline walk contact pose: front-left paw reaching forward, hind-right paw extended forward, front-right & hind-left pushing back.",
      "4. [walk-1] Classic feline walk passing pose: near front leg vertical supporting weight, far legs crossing underneath, low sleek back.",
      "BOTTOM ROW (left to right):",
      "5. [walk-2] Opposite feline walk contact pose: front-right paw reaching forward, hind-left paw extended forward, opposite legs back.",
      "6. [walk-3] Feline walk gather/push-off pose: head dipped slightly forward, body coiled smoothly mid-stride, tail undulating low.",
      "7. [run-0] High-speed feline gallop STRETCHED extension: spine fully elongated horizontally, front legs reaching far ahead, hind legs kicking far behind, airborne.",
      "8. [run-1] High-speed feline gallop GATHERED tuck: spine arched tightly upward, front and hind paws tucked together close under belly.",
      "Background: solid uniform flat pure neon green #00FF00 everywhere outside each cat's dark ink outline.",
      "STRICT NEGATIVES: NO grid lines, NO divider lines, NO cell boxes, NO labels, NO numbers, NO white sticker border, NO white halo, NO ground shadow, NO motion blur lines.",
    ].join("\n"),
    sheetBPrompt: (subj) => [
      "Create a clean 2D game sprite sheet with EXACTLY 4 columns x 2 rows (8 equal invisible cells) of the EXACT SAME tuxedo cat from the attached reference image.",
      `Character: ${subj}. Keep exact identical head size, fur markings (black coat, white bib, white paws, white tail tip, amber eyes), and bold dark #141824 cel-shaded ink style in all 8 cells.`,
      "CRITICAL: ALL 8 cats face RIGHT in strict side profile, same body scale, centered in their own grid cell with generous empty green margin on all 4 sides. NEVER overlap neighbors.",
      "TOP ROW (left to right):",
      "1. [run-2] High-speed feline sprint airborne float: sleek horizontal body off the ground, forelegs tucked forward, hind legs trailing back, tail straight behind.",
      "2. [run-3] High-speed feline sprint rear push-off: hind paws driving forcefully off the ground, front paws reaching forward for landing.",
      "3. [attack-0] Coiled feline pounce crouch windup: belly low, ears flattened back, haunches compressed tight, amber eyes locked forward, tail bristled low.",
      "4. [attack-1] Fierce forward feline lunge claw-swipe strike: body leaping forward, front paw slashed high and outward with claws spread, mouth open hissing.",
      "BOTTOM ROW (left to right):",
      "5. [jump-0] High agile feline upward jump: body angled 40 degrees upward, hind legs extending down, front paws reaching up and forward.",
      "6. [jump-1] Graceful arched mid-air feline leap: back softly arched at apex, tail streaming behind for balance, legs tucked for landing.",
      "7. [death-0] Startled hit recoil knockback: front paws lifted off ground, ears pinned flat, back hunched backward, eyes squeezed shut.",
      "8. [death-1] Defeated comical KO flop lying completely flat on its side: limp paws up slightly, tail flat, head resting on ground, dizzy swirl/closed X-eyes.",
      "Background: solid uniform flat pure neon green #00FF00 everywhere outside each cat's dark ink outline.",
      "STRICT NEGATIVES: NO grid lines, NO divider lines, NO cell boxes, NO labels, NO numbers, NO white sticker border, NO white halo, NO ground shadow, NO impact stars outside body.",
    ].join("\n"),
    clips: {
      idle: { frames: [0, 1], fps: 4, loop: true },
      walk: { frames: [2, 3, 4, 5], fps: 8, loop: true },
      run: { frames: [6, 7, 8, 9], fps: 11, loop: true },
      attack: { frames: [10, 11], fps: 8, loop: false },
      jump: { frames: [12, 13], fps: 8, loop: false },
      death: { frames: [14, 15], fps: 5, loop: false },
    },
  },
};

function parseArgs(argv) {
  const out = { pack: "", only: "" };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--pack" && argv[i + 1]) out.pack = argv[++i];
    else if (argv[i] === "--only" && argv[i + 1]) out.only = argv[++i];
  }
  return out;
}

function loadGeminiApiKey() {
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) {
    return process.env.GEMINI_API_KEY.trim();
  }
  if (fs.existsSync(VEO_CONFIG_PATH)) {
    const cfg = JSON.parse(fs.readFileSync(VEO_CONFIG_PATH, "utf8"));
    if (cfg && typeof cfg.apiKey === "string" && cfg.apiKey.trim()) {
      return cfg.apiKey.trim();
    }
  }
  throw new Error("Missing Gemini API key");
}

function fileToInlinePart(filePath, mimeType = "image/png") {
  return { inlineData: { mimeType, data: fs.readFileSync(filePath).toString("base64") } };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function generateGeminiImage({ apiKey, parts, aspectRatio = "16:9", imageSize = "2K" }) {
  let lastErr = null;
  for (const model of IMAGE_MODELS) {
    const isV3 = model.startsWith("gemini-3");
    const imageConfig = isV3 ? { aspectRatio, imageSize } : { aspectRatio };
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const delays = [4000, 12000, 25000];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig: { responseModalities: ["IMAGE"], imageConfig },
          }),
          signal: AbortSignal.timeout(120000),
        });
        if (!resp.ok) {
          const txt = await resp.text().catch(() => "");
          lastErr = new Error(`${model} HTTP ${resp.status}: ${txt.slice(0, 220)}`);
          if ((resp.status === 429 || resp.status === 503 || resp.status === 500) && attempt < 2) {
            await sleep(delays[attempt]);
            continue;
          }
          break;
        }
        const data = await resp.json();
        const candParts = (((data || {}).candidates || [])[0] || {}).content?.parts || [];
        const imgPart = candParts.find((pt) => pt.inlineData && pt.inlineData.data);
        if (!imgPart) {
          lastErr = new Error(`${model} returned no image data`);
          break;
        }
        return { buffer: Buffer.from(imgPart.inlineData.data, "base64"), model };
      } catch (err) {
        lastErr = err;
        if (attempt < 2) await sleep(delays[attempt]);
      }
    }
  }
  throw lastErr || new Error("Gemini image generation failed");
}

function backupExisting(packDir, packId) {
  const backupDir = path.join(packDir, "orig-cutout-backup");
  if (fs.existsSync(backupDir)) return;
  fs.mkdirSync(backupDir, { recursive: true });
  for (const fn of [`${packId}-cel12.png`, `${packId}-cel12.json`, `${packId}-cel12-qa.png`, "seed.png", "spec.json"]) {
    const src = path.join(packDir, fn);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(backupDir, fn));
  }
  console.log(`[backup] saved legacy cutout files to ${backupDir}`);
}

const COMPILE_PY = `
import json, os, sys
from collections import deque
from PIL import Image, ImageDraw

pack_dir, pack_id, label, clips_json = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
clips = json.loads(clips_json)
sheet_a = Image.open(os.path.join(pack_dir, "sheet-a.png")).convert("RGB")
sheet_b = Image.open(os.path.join(pack_dir, "sheet-b.png")).convert("RGB")

def key_green_cell(cell_rgb):
    w, h = cell_rgb.size
    px = cell_rgb.load()
    # Mark border-connected pure/bright green background pixels
    def is_green(r, g, b):
        return g > 110 and (g - max(r, b)) > 35
    vis = bytearray(w * h)
    q = deque()
    for x in range(w):
        r, g, b = px[x, 0]
        if is_green(r, g, b): vis[x] = 1; q.append((x, 0))
        r, g, b = px[x, h - 1]
        if is_green(r, g, b): vis[(h - 1) * w + x] = 1; q.append((x, h - 1))
    for y in range(h):
        r, g, b = px[0, y]
        if is_green(r, g, b): vis[y * w] = 1; q.append((0, y))
        r, g, b = px[w - 1, y]
        if is_green(r, g, b): vis[y * w + (w - 1)] = 1; q.append((w - 1, y))
    while q:
        cx, cy = q.popleft()
        if cx > 0:
            idx = cy * w + cx - 1
            if not vis[idx]:
                r, g, b = px[cx - 1, cy]
                if is_green(r, g, b): vis[idx] = 1; q.append((cx - 1, cy))
        if cx + 1 < w:
            idx = cy * w + cx + 1
            if not vis[idx]:
                r, g, b = px[cx + 1, cy]
                if is_green(r, g, b): vis[idx] = 1; q.append((cx + 1, cy))
        if cy > 0:
            idx = (cy - 1) * w + cx
            if not vis[idx]:
                r, g, b = px[cx, cy - 1]
                if is_green(r, g, b): vis[idx] = 1; q.append((cx, cy - 1))
        if cy + 1 < h:
            idx = (cy + 1) * w + cx
            if not vis[idx]:
                r, g, b = px[cx, cy + 1]
                if is_green(r, g, b): vis[idx] = 1; q.append((cx, cy + 1))

    rgba = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    opx = rgba.load()
    fg_mask = bytearray(w * h)
    for y in range(h):
        row_off = y * w
        for x in range(w):
            r, g, b = px[x, y]
            ge = g - max(r, b)
            # Strip exterior flood-filled green AND trapped bright neon-green triangles between legs/tail
            if vis[row_off + x] or (g > 155 and ge > 65 and r < 130 and b < 130):
                continue
            # Despill green fringe around dark ink contour
            if ge > 18:
                g = min(g, max(r, b) + 8)
            if ge > 44:
                continue
            opx[x, y] = (r, g, b, 255)
            fg_mask[row_off + x] = 1

    # Connected component filter: keep ONLY the main cat body (drops any stray label text or divider line!)
    lbl = [0] * (w * h)
    cur = 0
    sizes = {}
    for y in range(h):
        row_off = y * w
        for x in range(w):
            idx = row_off + x
            if fg_mask[idx] and lbl[idx] == 0:
                cur += 1
                cnt = 0
                dq = deque([(x, y)])
                lbl[idx] = cur
                while dq:
                    cx, cy = dq.popleft()
                    cnt += 1
                    if cx > 0:
                        ni = cy * w + cx - 1
                        if fg_mask[ni] and lbl[ni] == 0: lbl[ni] = cur; dq.append((cx - 1, cy))
                    if cx + 1 < w:
                        ni = cy * w + cx + 1
                        if fg_mask[ni] and lbl[ni] == 0: lbl[ni] = cur; dq.append((cx + 1, cy))
                    if cy > 0:
                        ni = (cy - 1) * w + cx
                        if fg_mask[ni] and lbl[ni] == 0: lbl[ni] = cur; dq.append((cx, cy - 1))
                    if cy + 1 < h:
                        ni = (cy + 1) * w + cx
                        if fg_mask[ni] and lbl[ni] == 0: lbl[ni] = cur; dq.append((cx, cy + 1))
                sizes[cur] = cnt
    if sizes:
        main_lbl = max(sizes, key=sizes.get)
        main_sz = sizes[main_lbl]
        keep = {k for k, v in sizes.items() if v >= max(300, int(main_sz * 0.12))}
        for y in range(h):
            row_off = y * w
            for x in range(w):
                l = lbl[row_off + x]
                if l and l not in keep:
                    opx[x, y] = (0, 0, 0, 0)
    return rgba

def slice_4x2(sheet_img, inset_pct=0.015, trim_bottom_pct=0.0):
    sw, sh = sheet_img.size
    cw, ch = sw / 4.0, sh / 2.0
    cells = []
    for row in range(2):
        for col in range(4):
            px_l = cw * inset_pct
            py_t = ch * inset_pct
            py_b = ch * (inset_pct + trim_bottom_pct)
            box = (int(col * cw + px_l), int(row * ch + py_t), int((col + 1) * cw - px_l), int((row + 1) * ch - py_b))
            cells.append(key_green_cell(sheet_img.crop(box)))
    return cells

raw_frames = slice_4x2(sheet_a, inset_pct=0.01, trim_bottom_pct=0.0) + slice_4x2(sheet_b, inset_pct=0.025, trim_bottom_pct=0.115)
assert len(raw_frames) == 16

# Downscale slightly before computing bboxes keeps scale crisp and uniform
bboxes = [fr.getbbox() for fr in raw_frames]
valid_w = sorted([bb[2] - bb[0] for bb in bboxes if bb])
valid_h = sorted([bb[3] - bb[1] for bb in bboxes if bb])
CELL = 512
ANCHOR_Y_PX = int(CELL * 0.92)
ref_max = max(valid_w[len(valid_w)//2], valid_h[len(valid_h)//2])
global_scale = 398.0 / max(1, ref_max)

frames_dir = os.path.join(pack_dir, "frames")
os.makedirs(frames_dir, exist_ok=True)
atlas = Image.new("RGBA", (CELL * 4, CELL * 4), (0, 0, 0, 0))
frame_meta = []
final_frames = []

for i, fr in enumerate(raw_frames):
    bb = bboxes[i]
    canvas = Image.new("RGBA", (CELL, CELL), (0, 0, 0, 0))
    if bb:
        crop = fr.crop(bb)
        cw, ch = crop.size
        sc = min(global_scale, 456.0 / max(1, max(cw, ch)))
        nw, nh = max(1, int(round(cw * sc))), max(1, int(round(ch * sc)))
        resized = crop.resize((nw, nh), Image.Resampling.LANCZOS)
        dx = (CELL - nw) // 2
        if i in (12, 13):
            dy = max(20, min(CELL - nh - 20, int(CELL * 0.80) - nh))
        else:
            dy = max(16, min(CELL - nh - 12, ANCHOR_Y_PX - nh))
        canvas.alpha_composite(resized, (dx, dy))
        final_bb = canvas.getbbox()
    else:
        final_bb = None
    canvas.save(os.path.join(frames_dir, f"frame_{i:02d}.png"))
    atlas.alpha_composite(canvas, ((i % 4) * CELL, (i // 4) * CELL))
    final_frames.append(canvas)
    if final_bb:
        fx0, fy0, fx1, fy1 = final_bb
        frame_meta.append({"index": i, "x": fx0, "y": fy0, "w": fx1 - fx0, "h": fy1 - fy0, "cx": round((fx0 + fx1) / 2.0, 1), "by": fy1})
    else:
        frame_meta.append({"index": i, "x": 0, "y": 0, "w": 0, "h": 0, "cx": 256.0, "by": ANCHOR_Y_PX})

atlas.save(os.path.join(pack_dir, f"{pack_id}-cel12.png"))
final_frames[0].save(os.path.join(pack_dir, "seed.png"))

manifest = {
    "schemaVersion": 2,
    "id": pack_id,
    "label": label,
    "template": "quadruped-12",
    "stylePack": "arcade-cel-bold",
    "sourceType": "nano-banana",
    "family": "quadruped",
    "image": f"{pack_id}-cel12.png",
    "qaImage": f"{pack_id}-cel12-qa.png",
    "previewWebp": f"{pack_id}-cel12-preview.webp",
    "frameCount": 16,
    "cols": 4,
    "rows": 4,
    "frameW": CELL,
    "frameH": CELL,
    "anchorMode": "bottom-center",
    "anchor": {"x": 0.5, "y": 0.92},
    "clips": clips,
    "frames": frame_meta,
}
with open(os.path.join(pack_dir, f"{pack_id}-cel12.json"), "w") as f:
    json.dump(manifest, f, indent=2)

qa_cell = 320
qa = Image.new("RGBA", (qa_cell * 4, qa_cell * 4), (36, 46, 66, 255))
dr = ImageDraw.Draw(qa)
labels = ["idle-0","idle-1","walk-0","walk-1","walk-2","walk-3","run-0","run-1","run-2","run-3","atk-0","atk-1","jump-0","jump-1","death-0","death-1"]
for i, fr in enumerate(final_frames):
    ox, oy = (i % 4) * qa_cell, (i // 4) * qa_cell
    dr.rectangle([ox, oy, ox + qa_cell - 1, oy + qa_cell - 1], fill=(38, 48, 68, 255), outline=(72, 88, 114, 255), width=2)
    thumb = fr.resize((qa_cell - 20, qa_cell - 20), Image.Resampling.LANCZOS)
    qa.alpha_composite(thumb, (ox + 10, oy + 10))
    dr.rectangle([ox + 6, oy + 6, ox + 110, oy + 28], fill=(10, 14, 24, 210))
    dr.text((ox + 12, oy + 10), f"{i}: {labels[i]}", fill=(240, 246, 255, 255))
qa.convert("RGB").save(os.path.join(pack_dir, f"{pack_id}-cel12-qa.png"))

walk_imgs = [final_frames[idx].resize((320, 320), Image.Resampling.LANCZOS) for idx in [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]]
walk_imgs[0].save(os.path.join(pack_dir, f"{pack_id}-cel12-preview.webp"), save_all=True, append_images=walk_imgs[1:], duration=110, loop=0)
print(f"[compile] compiled 16 frames 512x512 -> {pack_id}-cel12.png (2048x2048)")
`;

async function main() {
  const args = parseArgs(process.argv);
  const packId = args.pack;
  const spec = PACK_PROMPTS[packId];
  if (!packId || !spec) {
    console.error(`Usage: node rebuild-pack-nano.mjs --pack <id> [--only seed|sheet-a|sheet-b|compile]`);
    console.error(`Available packs: ${Object.keys(PACK_PROMPTS).join(", ")}`);
    process.exit(1);
  }
  const packDir = path.join(CEL_ROOT, packId);
  fs.mkdirSync(packDir, { recursive: true });
  backupExisting(packDir, packId);

  const apiKey = loadGeminiApiKey();
  const seedRawPath = path.join(packDir, "seed-raw.png");
  const sheetAPath = path.join(packDir, "sheet-a.png");
  const sheetBPath = path.join(packDir, "sheet-b.png");

  const doSeed = !args.only || args.only === "seed";
  const doA = !args.only || args.only === "sheet-a";
  const doB = !args.only || args.only === "sheet-b";

  if (doSeed || !fs.existsSync(seedRawPath)) {
    console.log(`[1/4] Generating canonical seed for ${packId}...`);
    const { buffer, model } = await generateGeminiImage({
      apiKey,
      parts: [{ text: spec.seedPrompt(spec.subject) }],
      aspectRatio: "1:1",
      imageSize: "1K",
    });
    fs.writeFileSync(seedRawPath, buffer);
    console.log(`  ✓ saved seed-raw.png via ${model} (${Math.round(buffer.length / 1024)} KB)`);
  }

  if (doA) {
    console.log(`[2/4] Generating 4x2 Sheet A (idle/walk/run) for ${packId}...`);
    const { buffer, model } = await generateGeminiImage({
      apiKey,
      parts: [fileToInlinePart(seedRawPath), { text: spec.sheetAPrompt(spec.subject) }],
      aspectRatio: "16:9",
      imageSize: "2K",
    });
    fs.writeFileSync(sheetAPath, buffer);
    console.log(`  ✓ saved sheet-a.png via ${model} (${Math.round(buffer.length / 1024)} KB)`);
  }

  if (doB) {
    console.log(`[3/4] Generating 4x2 Sheet B (run/attack/jump/death) for ${packId}...`);
    const { buffer, model } = await generateGeminiImage({
      apiKey,
      parts: [fileToInlinePart(seedRawPath), { text: spec.sheetBPrompt(spec.subject) }],
      aspectRatio: "16:9",
      imageSize: "2K",
    });
    fs.writeFileSync(sheetBPath, buffer);
    console.log(`  ✓ saved sheet-b.png via ${model} (${Math.round(buffer.length / 1024)} KB)`);
  }

  console.log(`[4/4] Slicing, chroma-keying & compiling 512x512 atlas for ${packId}...`);
  execFileSync("python3", ["-c", COMPILE_PY, packDir, packId, spec.label, JSON.stringify(spec.clips)], { stdio: "inherit" });

  fs.writeFileSync(path.join(packDir, "spec.json"), JSON.stringify({
    id: packId,
    label: spec.label,
    template: spec.template,
    stylePack: "arcade-cel-bold",
    sourceType: "nano-banana",
    family: spec.family,
    subject: spec.subject,
    source: "rebuilt-blink-nano-512 (zero white sticker halo)",
    seedFile: "seed.png",
    rebuiltAt: new Date().toISOString(),
  }, null, 2));
  console.log(`✅ Done rebuilding ${packId}!`);
}

main().catch((err) => {
  console.error("❌ rebuild-pack-nano failed:", err.message);
  process.exit(1);
});
