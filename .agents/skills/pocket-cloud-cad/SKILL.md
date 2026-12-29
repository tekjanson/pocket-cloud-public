---
name: pocket-cloud-cad
description: MANDATORY for any 3D-printing, CAD, enclosure, mount, bracket, case, or STL/STEP request. Routes all CAD work through Pocket Cloud CAD Studio (build123d) instead of ad-hoc OpenSCAD/CadQuery/hand-written STL.
---

# Pocket Cloud CAD — CAD Studio is the ONLY path

**Trigger:** the user asks to design, model, print, or tweak any physical/3D object (box, case, mount, bracket, holder, cover, enclosure, jig, gift/prop, STL/STEP/3MF). This is NOT optional and NOT model-dependent — Claude, Gemini, Codex, or any other agent must follow it.

**Forbidden:** writing `.scad`, raw STL, CadQuery, or standalone Python/Blender scripts in the repo or `/tmp`; installing OpenSCAD; telling the user "I can't render, here is a file". If CAD Studio is unreachable, report the blocker (`./scripts/clusterctl status`, `curl http://pocket-cloud.local:8080/cad-studio/api/health`) — do not fall back silently.

## Workflow (repeat every time)

0. **Decompose + audit for print/assembly — see "Print-Ready & Assemblable" below. Not optional.**
1. **Look first:** `cluster_cad {action:"list"}` (or `./scripts/clusterctl graph query cad`). Reuse/extend an existing project (`update`) instead of duplicating; check `apps/cad-studio/presets/*` for patterns (`tablet-wall-mount`, `fit-test-coupon-amica`, `aa-home-remote-6btn`).
2. **Measure from the user's photo/description** (tape measure, known parts); state assumptions and expose them as `params`.
3. **Create:** `cluster_cad {action:"create", projectId:"kebab-id", title, description, params:{...}, code:<model.py>}`.
   - `model.py` defines `build(params)` using **build123d** and returns `{"part": Compound, "parts": {name: shape}, "colorParts": [{"key","label","color":"#hex","shape"}], "notes": [...]}`.
   - **Multicolor** → one `colorParts` entry per filament colour; **multi-piece** → `parts`. Never merge parts that print in different colours.
   - Parametric: every dimension/clearance from `params` with defaults.
   - Gotchas: `Box` heights must be > 0 (`Standard_DomainError`); the combined `model.stl` may report non-watertight when touching multicolor parts share faces — the per-part `part-*.stl` / `color-*.stl` are what gets printed, verify those.
4. **Build:** `cluster_cad {action:"build", projectId, note}`; read `builds/latest/preview.png` and `metrics` (bbox, bedFit, watertight per part). On failure fix and re-`update` + `build`.
5. **Design for printing:** orient to avoid supports (open-faced parts print open side up / face on bed), bridge limits, 0.2–0.4 mm fit clearance, 3 mm+ walls. Put the print orientation in `notes`.
6. **Report:** project id, UI link `http://pocket-cloud.local:8080/cad-studio/`, files in `~/.cluster/cad-studio/projects/<id>/builds/latest/`, bbox, per-part print orientation, and what needs a physical test fit.
7. After a notable new project run `./scripts/clusterctl graph sync`.

Tool/CLI map: MCP `cluster_cad` (`list|get|create|update|build`); app `apps/cad-studio` (port 3500, `/cad-studio`).

## Print-Ready & Assemblable (MANDATORY design rules)

A model that merely *builds* is not done. It must be **split into pieces that print support-free and assemble**. The reusable helper `print_kit` (auto-importable in `model.py` next to `dfm_audit`) automates this:

```python
from dfm_audit import summarize_dfm
from print_kit import print_pose, peg, socket, layout_plate, audit_print_part, audit_assembly
from volume_opt import lighten_plate, lighten_wall_truss, audit_structural_integrity, optimize_volume, snap_to_nozzle
```

- **Minimal-volume, non-brittle optimization (`volume_opt`):** Use `lighten_plate(..., style="hex"|"truss"|"slots")` for horizontal plates with `keep_zones` around pegs/towers, `lighten_wall_truss(..., axis="X"|"Y")` for ≥48° support-free diamond truss windows in vertical walls/gussets, and `audit_structural_integrity(shape, label)` to verify non-brittle wall thickness + Z-layer cross-section strength. Define `OPTIMIZE_SPACE` in `model.py` to enable `POST /api/projects/:id/optimize` (and the **Optimize Volume** button in CAD Studio UI).

1. **Decompose by print orientation.** One piece per natural flat face. Open-bottom shells print upside-down (closed face on bed). Plates/ribbons/labels print as flat plates (outer face down, pegs up). Anything round/standing (bows, knobs) is built from stacked flat layers or two halves — never a vertical torus or overhanging dome.
2. **No supports:** every printed face either touches the bed, is vertical, or leans ≤45°. Bridges ≤ ~10 mm. Small horizontal holes ≤ ~5 mm. Chamfer/fillet instead of overhangs.
3. **Assembly features:** locator pegs (`peg(d,h)`, Ø4 × 1.4) into blind sockets (`+0.2 mm` clearance per side, depth = peg + 0.1), stacked layers joined by a through-peg, glue (CA/epoxy) on mating faces. Add alignment so parts cannot go on wrong.
4. **Single solid per part**, flat-based (`print_pose(shape, rot)` rotates, centres, rests it on Z=0), fits the bed (default 256×256×256 Bambu P1S; pass `bed_x/y/z` params).
5. **Multicolor:** one piece per colour in `colorParts` (assembled pose, for the preview/slicer) and `parts` = print-posed pieces. Put small pieces on one `layout_plate(...)` plate named `accessory_plate`.
6. **Audit in the model:** build `checks = audit_print_part(piece, name)` for each printed piece + `audit_assembly([(label, a, b), ...])` for mating pairs in assembled pose, then `"dfm": summarize_dfm(checks)` in the returned dict. The audit catches real bugs (e.g. it caught an accidental 0.5 mm membrane across a loop hole).
7. **Gate before reporting (automated):**
   ```bash
   node scripts/cad-print-check.js <projectId>      # exit 0 = PASS; lists every failing check
   ```
   Fix model → `update` → `build` → re-run until PASS. Never tell the user a part is print-ready without PASS.
8. **Report a PRINT PLAN:** per piece: colour, count, orientation, supports (none), est. time/weight; assembly order; test-fit advice (print a small clearance coupon first for tight fits).

Template to copy: `apps/cad-studio/presets/tree-power-strip-present/model.py` (multi-part, multicolor, support-free, audited, 43/43 checks).

### Size to the real object — and to the printer
- Measure **every** protrusion, not just the main body: plugs, adapters, cords and their bend radius add to the envelope. Cover the whole envelope plus clearance; a cover that only fits the bare body is wrong (the first tree-strip cover was ~40% too small).
- When the user says "fill the build plate", size the main piece to ~95% of the bed (P1S 256³) and let `layout_plate` bin-pack the rest across extra plates (top-level plates may be separate `parts`).
- After any bed/size change re-run `cad-print-check.js`; `apps deploy cad-studio` skips the local host, use `--node <host-id> --no-bump` there too when `lib/` changes.
