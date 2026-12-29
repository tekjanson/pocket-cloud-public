import json
import re
from pathlib import Path
from typing import Dict, List, Optional


def hex_to_godot_rgb(hex_color: str, fallback: str = "#ef4444") -> str:
    s = str(hex_color or fallback).strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    if not re.match(r"^[0-9a-fA-F]{6}$", s):
        s = fallback.lstrip("#")
    r = int(s[0:2], 16) / 255.0
    g = int(s[2:4], 16) / 255.0
    b = int(s[4:6], 16) / 255.0
    return f"Color({r:.3f}, {g:.3f}, {b:.3f}, 1.0)"


PROJECT_GODOT_TMPL = """config_version=5

[application]
config/name="PocketCloudVideoScene"
run/main_scene="res://main.tscn"
config/features=PackedStringArray("4.3", "GL Compatibility")

[display]
window/size/viewport_width={width}
window/size/viewport_height={height}
window/stretch/mode="viewport"

[rendering]
renderer/rendering_method="gl_compatibility"
renderer/rendering_method.mobile="gl_compatibility"
anti_aliasing/quality/msaa_3d=2
"""


MAIN_TSCN = """[gd_scene load_steps=2 format=3]

[ext_resource type="Script" path="res://main.gd" id="1"]

[node name="Main" type="Node3D"]
script = ExtResource("1")
"""


CLUSTER_ORBIT_GD = """extends Node3D

var elapsed: float = 0.0
var duration: float = __DURATION__
var accent: Color = __ACCENT__
var core_mesh: MeshInstance3D
var ring1: MeshInstance3D
var ring2: MeshInstance3D
var nodes_pivot: Node3D
var packets: Array = []
var cam: Camera3D
var phones: Array = []

func _make_mat(albedo: Color, emission: Color, emit_energy: float, metallic: float = 0.65, rough: float = 0.22) -> StandardMaterial3D:
\tvar m := StandardMaterial3D.new()
\tm.albedo_color = albedo
\tm.metallic = metallic
\tm.roughness = rough
\tif emit_energy > 0.0:
\t\tm.emission_enabled = true
\t\tm.emission = emission
\t\tm.emission_energy_multiplier = emit_energy
\treturn m

func _ready() -> void:
\tvar env := Environment.new()
\tenv.background_mode = Environment.BG_COLOR
\tenv.background_color = Color(0.02, 0.03, 0.07, 1.0)
\tenv.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
\tenv.ambient_light_color = Color(0.14, 0.19, 0.30, 1.0)
\tenv.ambient_light_energy = 1.3
\tenv.glow_enabled = true
\tenv.glow_intensity = 1.1
\tenv.glow_bloom = 0.35
\tenv.fog_enabled = true
\tenv.fog_light_color = Color(0.03, 0.05, 0.12, 1.0)
\tenv.fog_density = 0.028
\tvar we := WorldEnvironment.new()
\twe.environment = env
\tadd_child(we)

\tcam = Camera3D.new()
\tcam.fov = 48.0
\tcam.position = Vector3(0.0, 4.2, 10.5)
\tadd_child(cam)

\tvar key := DirectionalLight3D.new()
\tkey.rotation_degrees = Vector3(-42.0, 34.0, 0.0)
\tkey.light_energy = 2.0
\tkey.light_color = Color(0.88, 0.94, 1.0, 1.0)
\tadd_child(key)

\tvar rim := OmniLight3D.new()
\trim.position = Vector3(-4.5, 3.8, -3.5)
\trim.light_color = accent
\trim.light_energy = 6.0
\trim.omni_range = 18.0
\tadd_child(rim)

\tvar sky_light := OmniLight3D.new()
\tsky_light.position = Vector3(4.5, 3.2, 3.5)
\tsky_light.light_color = Color(0.22, 0.74, 0.97, 1.0)
\tsky_light.light_energy = 5.5
\tsky_light.omni_range = 18.0
\tadd_child(sky_light)

\t# Reflective dark floor + radial grid rings
\tvar floor_m := MeshInstance3D.new()
\tvar plane := PlaneMesh.new()
\tplane.size = Vector2(46.0, 46.0)
\tfloor_m.mesh = plane
\tfloor_m.position = Vector3(0.0, -1.7, 0.0)
\tfloor_m.material_override = _make_mat(Color(0.035, 0.055, 0.10, 1.0), Color(0, 0, 0), 0.0, 0.85, 0.16)
\tadd_child(floor_m)

\tfor r_idx in range(4):
\t\tvar gr := MeshInstance3D.new()
\t\tvar tm := TorusMesh.new()
\t\ttm.inner_radius = 2.6 + float(r_idx) * 1.6
\t\ttm.outer_radius = 2.64 + float(r_idx) * 1.6
\t\tgr.mesh = tm
\t\tgr.position = Vector3(0.0, -1.66, 0.0)
\t\tgr.material_override = _make_mat(Color(0.1, 0.15, 0.25, 1.0), Color(0.22, 0.74, 0.97, 1.0), 0.55)
\t\tadd_child(gr)

\t# Multi-part Studio GPU Tower Monolith: chassis + copper fin stack + corner pillars + LED strips
\tvar chassis := MeshInstance3D.new()
\tvar cbox := BoxMesh.new()
\tcbox.size = Vector3(1.5, 2.7, 1.5)
\tchassis.mesh = cbox
\tchassis.material_override = _make_mat(Color(0.06, 0.08, 0.14, 1.0), Color(0.0, 0.0, 0.0), 0.0, 0.9, 0.22)
\tadd_child(chassis)

\tcore_mesh = MeshInstance3D.new()
\tvar spire := BoxMesh.new()
\tspire.size = Vector3(0.08, 2.5, 0.08)
\tcore_mesh.mesh = spire
\tcore_mesh.material_override = _make_mat(Color(0.1, 0.14, 0.22, 1.0), accent, 0.55, 0.9, 0.2)
\tadd_child(core_mesh)

\tvar copper_mat := _make_mat(Color(0.85, 0.48, 0.12, 1.0), Color(0.65, 0.22, 0.04, 1.0), 0.45, 0.92, 0.2)
\tfor fin_idx in range(11):
\t\tvar fin := MeshInstance3D.new()
\t\tvar fbox := BoxMesh.new()
\t\tfbox.size = Vector3(1.72, 0.055, 1.28)
\t\tfin.mesh = fbox
\t\tfin.position = Vector3(0.0, -0.95 + float(fin_idx) * 0.19, 0.0)
\t\tfin.material_override = copper_mat
\t\tcore_mesh.add_child(fin)

\tvar corner_mat := _make_mat(Color(0.18, 0.23, 0.34, 1.0), Color(0.0, 0.0, 0.0), 0.0, 0.95, 0.18)
\tfor cx in [-0.74, 0.74]:
\t\tfor cz in [-0.74, 0.74]:
\t\t\tvar pil := MeshInstance3D.new()
\t\t\tvar pbox := BoxMesh.new()
\t\t\tpbox.size = Vector3(0.16, 2.82, 0.16)
\t\t\tpil.mesh = pbox
\t\t\tpil.position = Vector3(cx, 0.0, cz)
\t\t\tpil.material_override = corner_mat
\t\t\tcore_mesh.add_child(pil)

\tvar led_mat := _make_mat(accent, accent, 2.1, 0.2, 0.2)
\tfor sx in [-0.66, 0.66]:
\t\tvar strip := MeshInstance3D.new()
\t\tvar sbox := BoxMesh.new()
\t\tsbox.size = Vector3(0.05, 2.45, 0.06)
\t\tstrip.mesh = sbox
\t\tstrip.position = Vector3(sx, 0.0, 0.76)
\t\tstrip.material_override = led_mat
\t\tcore_mesh.add_child(strip)

\tring1 = MeshInstance3D.new()
\tvar t1 := TorusMesh.new()
\tt1.inner_radius = 2.25
\tt1.outer_radius = 2.31
\tring1.mesh = t1
\tring1.material_override = _make_mat(Color(0.15, 0.22, 0.35, 1.0), Color(0.22, 0.74, 0.97, 1.0), 1.9)
\tadd_child(ring1)

\tring2 = MeshInstance3D.new()
\tvar t2 := TorusMesh.new()
\tt2.inner_radius = 2.75
\tt2.outer_radius = 2.80
\tring2.mesh = t2
\tring2.material_override = _make_mat(Color(0.2, 0.12, 0.18, 1.0), accent, 1.8)
\tadd_child(ring2)

\t# Orbiting multi-part Android compute phone nodes (chassis + glossy OLED + rear camera island)
\tnodes_pivot = Node3D.new()
\tadd_child(nodes_pivot)
\tvar phone_count: int = 8
\tfor i in range(phone_count):
\t\tvar ang := (float(i) / float(phone_count)) * TAU
\t\tvar p_wrap := Node3D.new()
\t\tp_wrap.position = Vector3(cos(ang) * 4.85, sin(ang * 2.0) * 0.42, sin(ang) * 4.85)
\t\tp_wrap.look_at_from_position(p_wrap.position, Vector3.ZERO, Vector3.UP)
\t\tvar body := MeshInstance3D.new()
\t\tvar pb := BoxMesh.new()
\t\tpb.size = Vector3(0.62, 1.24, 0.08)
\t\tbody.mesh = pb
\t\tbody.material_override = _make_mat(Color(0.11, 0.15, 0.24, 1.0), Color(0.0, 0.0, 0.0), 0.0, 0.9, 0.18)
\t\tp_wrap.add_child(body)
\t\tvar scr := MeshInstance3D.new()
\t\tvar sb := BoxMesh.new()
\t\tsb.size = Vector3(0.54, 1.12, 0.015)
\t\tscr.mesh = sb
\t\tscr.position = Vector3(0.0, 0.0, -0.046)
\t\tvar scr_col := Color(0.22, 0.74, 0.97, 1.0) if (i % 2 == 0) else accent
\t\tscr.material_override = _make_mat(Color(0.04, 0.08, 0.16, 1.0), scr_col, 1.35, 0.15, 0.1)
\t\tp_wrap.add_child(scr)
\t\tvar cam_bump := MeshInstance3D.new()
\t\tvar cb := BoxMesh.new()
\t\tcb.size = Vector3(0.22, 0.28, 0.025)
\t\tcam_bump.mesh = cb
\t\tcam_bump.position = Vector3(-0.14, 0.40, 0.046)
\t\tcam_bump.material_override = _make_mat(Color(0.03, 0.04, 0.07, 1.0), Color(0.0, 0.0, 0.0), 0.0, 0.8, 0.15)
\t\tp_wrap.add_child(cam_bump)
\t\tnodes_pivot.add_child(p_wrap)
\t\tphones.append({"wrap": p_wrap, "base_y": p_wrap.position.y, "phase": float(i) * 0.8})

\t# Floating glowing data packets
\tfor j in range(24):
\t\tvar sp := MeshInstance3D.new()
\t\tvar sm := SphereMesh.new()
\t\tsm.radius = 0.085
\t\tsm.height = 0.17
\t\tsp.mesh = sm
\t\tvar pc := accent if (j % 3 == 0) else Color(0.22, 0.74, 0.97, 1.0)
\t\tsp.material_override = _make_mat(pc, pc, 2.6, 0.1, 0.2)
\t\tadd_child(sp)
\t\tpackets.append({"mesh": sp, "lane": float(j % 8), "offset": float(j) * 0.27})

func _process(delta: float) -> void:
\telapsed += delta
\tvar p := clampf(elapsed / maxf(duration, 0.5), 0.0, 1.0)
\t# Cinematic orbital crane camera sweep + subtle dolly-in
\tvar cam_ang := -0.45 + p * 1.45
\tvar radius := lerpf(10.6, 7.6, sin(p * PI * 0.5))
\tvar cam_y := 3.8 + sin(p * PI * 1.5) * 1.15
\tcam.position = Vector3(sin(cam_ang) * radius, cam_y, cos(cam_ang) * radius)
\tcam.look_at(Vector3(0.0, 0.25, 0.0), Vector3.UP)

\tcore_mesh.rotation.y = elapsed * 0.45
\tcore_mesh.position.y = sin(elapsed * 2.0) * 0.12
\tring1.rotation = Vector3(0.55 + sin(elapsed * 0.7) * 0.25, elapsed * 1.1, 0.3)
\tring2.rotation = Vector3(-0.65, -elapsed * 0.85, elapsed * 0.4)
\tnodes_pivot.rotation.y = elapsed * 0.32

\tfor ph in phones:
\t\tph["wrap"].position.y = ph["base_y"] + sin(elapsed * 2.2 + ph["phase"]) * 0.18

\tfor pk in packets:
\t\tvar t_val: float = fmod(elapsed * 0.85 + float(pk["offset"]), 1.0)
\t\tvar lane_ang: float = (float(pk["lane"]) / 8.0) * TAU + nodes_pivot.rotation.y
\t\tvar r: float = lerpf(4.6, 0.9, t_val)
\t\tvar arc_y: float = sin(t_val * PI) * 1.35
\t\tpk["mesh"].position = Vector3(cos(lane_ang) * r, arc_y, sin(lane_ang) * r)
"""


DATA_HIGHWAY_GD = """extends Node3D

var elapsed: float = 0.0
var duration: float = __DURATION__
var accent: Color = __ACCENT__
var cam: Camera3D
var gates: Array = []
var cubes: Array = []

func _make_mat(albedo: Color, emission: Color, emit_energy: float) -> StandardMaterial3D:
\tvar m := StandardMaterial3D.new()
\tm.albedo_color = albedo
\tm.metallic = 0.7
\tm.roughness = 0.2
\tm.emission_enabled = true
\tm.emission = emission
\tm.emission_energy_multiplier = emit_energy
\treturn m

func _ready() -> void:
\tvar env := Environment.new()
\tenv.background_mode = Environment.BG_COLOR
\tenv.background_color = Color(0.015, 0.025, 0.06, 1.0)
\tenv.glow_enabled = true
\tenv.glow_intensity = 1.3
\tenv.glow_bloom = 0.4
\tenv.fog_enabled = true
\tenv.fog_light_color = Color(0.02, 0.04, 0.10, 1.0)
\tenv.fog_density = 0.032
\tvar we := WorldEnvironment.new()
\twe.environment = env
\tadd_child(we)

\tcam = Camera3D.new()
\tcam.fov = 62.0
\tadd_child(cam)

\tvar dl := DirectionalLight3D.new()
\tdl.rotation_degrees = Vector3(-35.0, 20.0, 0.0)
\tdl.light_energy = 1.8
\tadd_child(dl)

\tfor i in range(18):
\t\tvar g := MeshInstance3D.new()
\t\tvar tm := TorusMesh.new()
\t\ttm.inner_radius = 3.2
\t\ttm.outer_radius = 3.35
\t\tg.mesh = tm
\t\tg.rotation_degrees = Vector3(90.0, 0.0, 0.0)
\t\tg.position = Vector3(0.0, 0.0, -float(i) * 4.5)
\t\tvar gc := accent if (i % 2 == 0) else Color(0.22, 0.74, 0.97, 1.0)
\t\tg.material_override = _make_mat(gc, gc, 1.9)
\t\tadd_child(g)
\t\tgates.append(g)

\tfor j in range(32):
\t\tvar c := MeshInstance3D.new()
\t\tvar bm := BoxMesh.new()
\t\tbm.size = Vector3(0.45, 0.45, 0.45)
\t\tc.mesh = bm
\t\tvar ang := float(j) * 0.7
\t\tc.position = Vector3(cos(ang) * 2.1, sin(ang) * 1.6, -float(j) * 2.4)
\t\tvar cc := Color(0.22, 0.74, 0.97, 1.0) if (j % 3 != 0) else accent
\t\tc.material_override = _make_mat(cc, cc, 1.6)
\t\tadd_child(c)
\t\tcubes.append({"mesh": c, "ang": ang, "z": c.position.z})

func _process(delta: float) -> void:
\telapsed += delta
\tvar fly_z := -elapsed * 7.5
\tcam.position = Vector3(sin(elapsed * 0.9) * 0.8, cos(elapsed * 0.7) * 0.45, fly_z)
\tcam.look_at(Vector3(sin(elapsed * 0.9 + 0.5) * 0.3, 0.0, fly_z - 10.0), Vector3.UP)
\tcam.rotation.z = sin(elapsed * 0.9) * 0.08
\tfor i in range(gates.size()):
\t\tvar g: MeshInstance3D = gates[i]
\t\tif g.position.z > cam.position.z + 2.0:
\t\t\tg.position.z -= 18.0 * 4.5
\t\tg.rotation.z = elapsed * (0.4 if i % 2 == 0 else -0.4)
\tfor cb in cubes:
\t\tvar m: MeshInstance3D = cb["mesh"]
\t\tif m.position.z > cam.position.z + 2.0:
\t\t\tm.position.z -= 32.0 * 2.4
\t\tm.rotation = Vector3(elapsed * 1.5, elapsed * 1.1, 0.0)
"""


STUDIO_TURNTABLE_GD = """extends Node3D

var elapsed: float = 0.0
var duration: float = __DURATION__
var accent: Color = __ACCENT__
var cam: Camera3D
var rig: Node3D

func _make_mat(albedo: Color, emission: Color, emit_energy: float, metallic: float = 0.75, rough: float = 0.18) -> StandardMaterial3D:
\tvar m := StandardMaterial3D.new()
\tm.albedo_color = albedo
\tm.metallic = metallic
\tm.roughness = rough
\tif emit_energy > 0.0:
\t\tm.emission_enabled = true
\t\tm.emission = emission
\t\tm.emission_energy_multiplier = emit_energy
\treturn m

func _ready() -> void:
\tvar env := Environment.new()
\tenv.background_mode = Environment.BG_COLOR
\tenv.background_color = Color(0.025, 0.035, 0.075, 1.0)
\tenv.glow_enabled = true
\tenv.glow_intensity = 1.0
\tenv.glow_bloom = 0.3
\tvar we := WorldEnvironment.new()
\twe.environment = env
\tadd_child(we)

\tcam = Camera3D.new()
\tcam.fov = 44.0
\tadd_child(cam)

\tvar l1 := OmniLight3D.new()
\tl1.position = Vector3(4.0, 4.5, 4.0)
\tl1.light_energy = 7.0
\tl1.light_color = Color(0.9, 0.96, 1.0, 1.0)
\tl1.omni_range = 20.0
\tadd_child(l1)

\tvar l2 := OmniLight3D.new()
\tl2.position = Vector3(-4.5, 2.5, -2.5)
\tl2.light_energy = 6.0
\tl2.light_color = accent
\tl2.omni_range = 18.0
\tadd_child(l2)

\trig = Node3D.new()
\tadd_child(rig)

\tvar disc := MeshInstance3D.new()
\tvar cm := CylinderMesh.new()
\tcm.top_radius = 2.6
\tcm.bottom_radius = 2.9
\tcm.height = 0.35
\tdisc.mesh = cm
\tdisc.position = Vector3(0.0, -1.1, 0.0)
\tdisc.material_override = _make_mat(Color(0.06, 0.09, 0.16, 1.0), Color(0.22, 0.74, 0.97, 1.0), 0.35)
\trig.add_child(disc)

\tfor k in range(5):
\t\tvar layer := MeshInstance3D.new()
\t\tvar bm := BoxMesh.new()
\t\tvar s := 1.8 - float(k) * 0.25
\t\tbm.size = Vector3(s, 0.28, s * 0.72)
\t\tlayer.mesh = bm
\t\tlayer.position = Vector3(0.0, -0.65 + float(k) * 0.42, 0.0)
\t\tlayer.rotation.y = float(k) * 0.28
\t\tvar col := accent if (k % 2 == 0) else Color(0.22, 0.74, 0.97, 1.0)
\t\tlayer.material_override = _make_mat(Color(0.1, 0.14, 0.22, 1.0), col, 0.95)
\t\trig.add_child(layer)

func _process(delta: float) -> void:
\telapsed += delta
\tvar p := clampf(elapsed / maxf(duration, 0.5), 0.0, 1.0)
\trig.rotation.y = elapsed * 0.65
\tvar ang := -0.35 + p * 1.1
\tvar dist := lerpf(7.2, 5.4, p)
\tcam.position = Vector3(sin(ang) * dist, 2.2 + sin(p * PI) * 0.8, cos(ang) * dist)
\tcam.look_at(Vector3(0.0, 0.1, 0.0), Vector3.UP)
"""


PRESETS: Dict[str, str] = {
    "cluster-orbit": CLUSTER_ORBIT_GD,
    "data-highway": DATA_HIGHWAY_GD,
    "studio-turntable": STUDIO_TURNTABLE_GD,
}


def build_godot_project(
    proj_dir: Path,
    *,
    preset: str = "cluster-orbit",
    duration_sec: float = 5.0,
    width: int = 1280,
    height: int = 720,
    fps: int = 30,
    accent: str = "#ef4444",
    custom_gdscript: Optional[str] = None,
    custom_tscn: Optional[str] = None,
) -> int:
    proj_dir.mkdir(parents=True, exist_ok=True)
    frames = max(15, int(round(float(duration_sec) * int(fps))))
    godot_color = hex_to_godot_rgb(accent)

    (proj_dir / "project.godot").write_text(
        PROJECT_GODOT_TMPL.format(width=width, height=height),
        encoding="utf-8",
    )
    (proj_dir / "main.tscn").write_text(
        custom_tscn.strip() + "\n" if custom_tscn else MAIN_TSCN,
        encoding="utf-8",
    )

    if preset == "custom" and custom_gdscript:
        gd_src = custom_gdscript
    else:
        tmpl = PRESETS.get(preset, CLUSTER_ORBIT_GD)
        gd_src = tmpl.replace("__DURATION__", f"{float(duration_sec):.3f}").replace("__ACCENT__", godot_color)

    (proj_dir / "main.gd").write_text(gd_src, encoding="utf-8")
    return frames
