#!/usr/bin/env node
/**
 * Build 6 canonical The End of Us world-building props in Blink-Nano
 * `arcade-cel-bold` 512x512 style on pure #00FF00 chroma-key green.
 *
 * Outputs:
 *   - ~/.cluster/data/cel-sheets/<id>/<id>-cel12.{png,json} + seed.png
 *   - apps/blink-breaker/public/assets/props/<id>.png (exact mirror of seed.png)
 *   - /tmp/book-props-contact.png (3x2 visual QA sheet)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const CEL_ROOT = path.join(os.homedir(), ".cluster", "data", "cel-sheets");
const PROPS_MIRROR = path.join(REPO_ROOT, "apps", "blink-breaker", "public", "assets", "props");
const VEO_CONFIG_PATH = path.join(os.homedir(), ".cluster", "data", "video-studio", ".veo-config.json");
const IMAGE_MODELS = ["gemini-3.1-flash-image-preview", "gemini-2.5-flash-image"];

const BOOK_PROPS = [
  {
    id: "prop-book-yellow-bus",
    label: "Mrs. Miller's County Bus",
    biome: "boston-industrial",
    requiredFloors: [1],
    chapterRef: "Ch. 4 · Wetware",
    prompt: "2D top-down 3/4 isometric arcade game prop of an old weathered faded yellow New England county school bus parked nose-in, muted paint, subtle rust along fenders, dusty tinted windows, dark #141824 bold ink outlines, warm Boston Bastion-craft cel shading, slight autumn leaves along wheels. Isolated on completely solid flat pure neon green #00FF00 background. NO white sticker border, NO ground plane, NO text, NO frame.",
  },
  {
    id: "prop-book-welding-arm",
    label: "Bay Three Welding Arm",
    biome: "boston-industrial",
    requiredFloors: [3],
    chapterRef: "Ch. 15 · The Foundry Detour",
    prompt: "2D 3/4 isometric arcade game prop of an industrial yellow articulated robotic welding arm mounted on a heavy bolted steel base, frozen mid-bow with a weathered hydraulic hose, small glowing amber standby strip, tiny dark rust-red hydraulic puddle on its baseplate. Bold dark #141824 ink outlines, crisp Boston Bastion-craft cel shading. Isolated on completely solid flat pure neon green #00FF00 background. NO white sticker border, NO ground plane, NO text, NO frame.",
  },
  {
    id: "prop-book-cryo-tank",
    label: "Cryo-Coolant Manifold Tank",
    biome: "cyber-server-vault",
    requiredFloors: [4],
    chapterRef: "Ch. 7 & 21 · Mercy Vault",
    prompt: "2D 3/4 isometric arcade game prop of a frost-rimmed vertical cylindrical hospital cryo-coolant tank wrapped in steel pipes, pale cyan glass coolant window glowing softly inside, brass pressure gauge dial, frost crystals clinging to base valves. Bold dark #141824 ink outlines, crisp cel shading. Isolated on completely solid flat pure neon green #00FF00 background. NO white sticker border, NO ground plane, NO text, NO frame.",
  },
  {
    id: "prop-book-brass-orrery",
    label: "Caretaker's Brass Orrery",
    biome: "cyber-server-vault",
    requiredFloors: [5],
    chapterRef: "Ch. 17 · The Caretaker of Circuits",
    prompt: "2D 3/4 isometric arcade game prop of an ornate weathered brass mechanical orrery planetarium and slender antique brass starlight telescope mounted on an octagonal dark slate pedestal, delicate rings and tiny glowing amber planet beads. Bold dark #141824 ink outlines, crisp cel shading. Isolated on completely solid flat pure neon green #00FF00 background. NO white sticker border, NO ground plane, NO text, NO frame.",
  },
  {
    id: "prop-book-mirror-rack",
    label: "Mirror-Tape Archive Rack",
    biome: "cyber-server-vault",
    requiredFloors: [7],
    chapterRef: "Ch. 21 · The Mirror Archive",
    prompt: "2D 3/4 isometric arcade game prop of a tall gothic-industrial Boston Public Library server pedestal combining glowing cyan glass-reel magnetic tape spools above weathered brass card-catalog index drawers framed in dark walnut and steel. Bold dark #141824 ink outlines, crisp cel shading. Isolated on completely solid flat pure neon green #00FF00 background. NO white sticker border, NO ground plane, NO text, NO frame.",
  },
  {
    id: "prop-book-seed-vault",
    label: "Conservatory Seed Vault Bench",
    biome: "new-england-forest",
    requiredFloors: [10],
    chapterRef: "Ch. 25 & Epilogue · Glass Sanctum",
    prompt: "2D 3/4 isometric arcade game prop of an arched weathered brass glass conservatory planter bench filled with lush bright green seedlings and fern sprouts, a warm glowing brass tin lamp and two stacked brown leather notebooks resting neatly on the corner shelf. Bold dark #141824 ink outlines, crisp cel shading. Isolated on completely solid flat pure neon green #00FF00 background. NO white sticker border, NO ground plane, NO text, NO frame.",
  },
];

function loadGeminiApiKey() {
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) return process.env.GEMINI_API_KEY.trim();
  if (fs.existsSync(VEO_CONFIG_PATH)) {
    const cfg = JSON.parse(fs.readFileSync(VEO_CONFIG_PATH, "utf8"));
    if (cfg && typeof cfg.apiKey === "string" && cfg.apiKey.trim()) return cfg.apiKey.trim();
  }
  throw new Error("Missing Gemini API key");
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function generatePropRaw(apiKey, prompt) {
  let lastErr = null;
  for (const model of IMAGE_MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const imageConfig = model.startsWith("gemini-3") ? { aspectRatio: "1:1", imageSize: "1K" } : { aspectRatio: "1:1" };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { responseModalities: ["IMAGE"], imageConfig },
          }),
          signal: AbortSignal.timeout(90000),
        });
        if (!resp.ok) {
          const txt = await resp.text().catch(() => "");
          lastErr = new Error(`${model} HTTP ${resp.status}: ${txt.slice(0, 180)}`);
          if ((resp.status === 429 || resp.status === 503 || resp.status === 500) && attempt < 2) {
            await sleep([4000, 10000, 20000][attempt]);
            continue;
          }
          break;
        }
        const data = await resp.json();
        const parts = (((data || {}).candidates || [])[0] || {}).content?.parts || [];
        const imgPart = parts.find((p) => p.inlineData && p.inlineData.data);
        if (!imgPart) { lastErr = new Error(`${model} returned no image`); break; }
        return { buffer: Buffer.from(imgPart.inlineData.data, "base64"), model };
      } catch (err) {
        lastErr = err;
        if (attempt < 2) await sleep([4000, 10000, 20000][attempt]);
      }
    }
  }
  throw lastErr || new Error("Prop generation failed");
}

const KEY_PY = `
import json, os, sys
from collections import deque
from PIL import Image, ImageDraw

spec_list = json.loads(sys.argv[1])
contact_path = sys.argv[2]

def key_green(img_rgb):
    w, h = img_rgb.size
    px = img_rgb.load()
    def is_g(r, g, b): return g > 105 and (g - max(r, b)) > 34
    vis = bytearray(w * h)
    q = deque()
    for x in range(w):
        if is_g(*px[x, 0]): vis[x] = 1; q.append((x, 0))
        if is_g(*px[x, h - 1]): vis[(h - 1) * w + x] = 1; q.append((x, h - 1))
    for y in range(h):
        if is_g(*px[0, y]): vis[y * w] = 1; q.append((0, y))
        if is_g(*px[w - 1, y]): vis[y * w + (w - 1)] = 1; q.append((w - 1, y))
    while q:
        cx, cy = q.popleft()
        for nx, ny in ((cx-1, cy), (cx+1, cy), (cx, cy-1), (cx, cy+1)):
            if 0 <= nx < w and 0 <= ny < h:
                idx = ny * w + nx
                if not vis[idx] and is_g(*px[nx, ny]):
                    vis[idx] = 1; q.append((nx, ny))
    rgba = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    opx = rgba.load()
    fg_mask = bytearray(w * h)
    for y in range(h):
        ro = y * w
        for x in range(w):
            r, g, b = px[x, y]
            ge = g - max(r, b)
            if vis[ro + x] or (g > 155 and ge > 65 and r < 125 and b < 125):
                continue
            if ge > 18:
                g = min(g, max(r, b) + 8)
            if ge > 44:
                continue
            opx[x, y] = (r, g, b, 255)
            fg_mask[ro + x] = 1
    lbl = [0] * (w * h)
    cur = 0; sizes = {}
    for y in range(h):
        ro = y * w
        for x in range(w):
            idx = ro + x
            if fg_mask[idx] and lbl[idx] == 0:
                cur += 1; cnt = 0
                dq = deque([(x, y)]); lbl[idx] = cur
                while dq:
                    cx, cy = dq.popleft(); cnt += 1
                    for nx, ny in ((cx-1, cy), (cx+1, cy), (cx, cy-1), (cx, cy+1)):
                        if 0 <= nx < w and 0 <= ny < h:
                            ni = ny * w + nx
                            if fg_mask[ni] and lbl[ni] == 0:
                                lbl[ni] = cur; dq.append((nx, ny))
                sizes[cur] = cnt
    if sizes:
        main_sz = max(sizes.values())
        keep = {k for k, v in sizes.items() if v >= max(240, int(main_sz * 0.05))}
        for y in range(h):
            ro = y * w
            for x in range(w):
                l = lbl[ro + x]
                if l and l not in keep:
                    opx[x, y] = (0, 0, 0, 0)
    return rgba

CW, CH = 360, 360
sheet = Image.new("RGB", (CW * 3, CH * 2), (34, 42, 58))
dr = ImageDraw.Draw(sheet)

for idx, sp in enumerate(spec_list):
    raw_im = Image.open(sp["rawPath"]).convert("RGB")
    keyed = key_green(raw_im)
    bb = keyed.getbbox()
    canvas = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
    if bb:
        crop = keyed.crop(bb)
        cw, ch = crop.size
        sc = 448.0 / max(1, max(cw, ch))
        nw, nh = max(1, int(round(cw * sc))), max(1, int(round(ch * sc)))
        resized = crop.resize((nw, nh), Image.Resampling.LANCZOS)
        dx = (512 - nw) // 2
        dy = max(16, min(512 - nh - 16, 474 - nh))
        canvas.alpha_composite(resized, (dx, dy))
    canvas.save(sp["seedPath"])
    canvas.save(sp["atlasPath"])
    canvas.save(sp["mirrorPath"])
    f0 = canvas.getbbox() or (0, 0, 512, 512)
    manifest = {
        "schemaVersion": 2,
        "id": sp["id"],
        "label": sp["label"],
        "template": "prop-1",
        "stylePack": "arcade-cel-bold",
        "sourceType": "glb-prop-nano",
        "family": "prop",
        "biome": sp["biome"],
        "requiredFloors": sp["requiredFloors"],
        "chapterRef": sp["chapterRef"],
        "image": sp["id"] + "-cel12.png",
        "frameCount": 1,
        "cols": 1,
        "rows": 1,
        "frameW": 512,
        "frameH": 512,
        "anchorMode": "bottom-center",
        "anchor": {"x": 0.5, "y": 0.92},
        "clips": {"views": {"frames": [0], "fps": 1, "loop": True}},
        "frames": [{"index": 0, "x": f0[0], "y": f0[1], "w": f0[2]-f0[0], "h": f0[3]-f0[1], "cx": round((f0[0]+f0[2])/2.0, 1), "by": f0[3]}],
    }
    with open(sp["manifestPath"], "w") as f:
        json.dump(manifest, f, indent=2)
    with open(sp["specPath"], "w") as f:
        json.dump({"id": sp["id"], "label": sp["label"], "family": "prop", "biome": sp["biome"], "requiredFloors": sp["requiredFloors"], "chapterRef": sp["chapterRef"], "sourceType": "glb-prop-nano"}, f, indent=2)

    ox, oy = (idx % 3) * CW, (idx // 3) * CH
    dr.rectangle([ox, oy, ox + CW - 1, oy + CH - 1], fill=(42, 52, 72), outline=(88, 106, 134), width=2)
    th = canvas.resize((CW - 24, CH - 48), Image.Resampling.LANCZOS)
    sheet.paste(th, (ox + 12, oy + 36), th)
    dr.rectangle([ox + 6, oy + 6, ox + CW - 6, oy + 30], fill=(10, 14, 24))
    dr.text((ox + 12, oy + 12), f"F{sp['requiredFloors'][0]} · {sp['label']}", fill=(248, 244, 210))

sheet.save(contact_path)
print(f"[props] compiled {len(spec_list)} props -> {contact_path}")
`;

async function main() {
  const apiKey = loadGeminiApiKey();
  fs.mkdirSync(PROPS_MIRROR, { recursive: true });
  const specs = [];
  await Promise.all(BOOK_PROPS.map(async (prop) => {
    const dir = path.join(CEL_ROOT, prop.id);
    fs.mkdirSync(dir, { recursive: true });
    const rawPath = path.join(dir, "raw.png");
    if (!fs.existsSync(rawPath) || process.argv.includes("--force")) {
      console.log(`[gen] ${prop.id} (F${prop.requiredFloors[0]})...`);
      const { buffer, model } = await generatePropRaw(apiKey, prop.prompt);
      fs.writeFileSync(rawPath, buffer);
      console.log(`  ✓ ${prop.id} via ${model} (${Math.round(buffer.length / 1024)} KB)`);
    } else {
      console.log(`[cache] ${prop.id} raw.png exists`);
    }
    specs.push({
      ...prop,
      rawPath,
      seedPath: path.join(dir, "seed.png"),
      atlasPath: path.join(dir, `${prop.id}-cel12.png`),
      manifestPath: path.join(dir, `${prop.id}-cel12.json`),
      specPath: path.join(dir, "spec.json"),
      mirrorPath: path.join(PROPS_MIRROR, `${prop.id}.png`),
    });
  }));
  // Keep deterministic order for contact sheet
  specs.sort((a, b) => a.requiredFloors[0] - b.requiredFloors[0]);
  execFileSync("python3", ["-c", KEY_PY, JSON.stringify(specs), "/tmp/book-props-contact.png"], { stdio: "inherit" });
  console.log("✅ All 6 canonical book world props built and mirrored!");
}

main().catch((err) => {
  console.error("❌ build-book-props-nano failed:", err.message);
  process.exit(1);
});
