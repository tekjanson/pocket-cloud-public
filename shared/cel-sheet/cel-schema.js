(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.PocketCelSchema = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const CEL_SCHEMA_VERSION = 2;

  const MOVESET_PRESETS = {
    "walk-8": {
      id: "walk-8",
      clipName: "walk",
      label: "8-Frame Upright Walk Cycle",
      cols: 4,
      rows: 2,
      frames: 8,
      fps: 12,
      loop: true,
      aspect: "2:1",
      isLocomotion: true,
      framing: "relaxed upright side-3/4 walk cycle facing RIGHT (DISTINCT from a sprint — natural torso angle, smooth heel-to-toe roll)",
      poses: [
        { slot: "walk_contact_r", label: "Contact R", pose: "RIGHT leg forward heel touching ground, LEFT leg trailing back pushing toe off, LEFT arm swung forward, RIGHT arm swung back, upright posture" },
        { slot: "walk_down_r", label: "Down R", pose: "weight absorbing DOWN on bent RIGHT knee directly under torso, LEFT foot lifting behind, head at LOWEST height of walk cycle, slight forward settle" },
        { slot: "walk_passing_r", label: "Passing R", pose: "RIGHT leg straight supporting weight vertically, LEFT knee passing right beside RIGHT knee swinging forward, arms crossing near torso sides" },
        { slot: "walk_up_r", label: "Up/Push R", pose: "pushing UP high on ball of RIGHT foot, LEFT knee extending forward ahead of body, head at HIGHEST point of walk cycle, weapon trailing naturally" },
        { slot: "walk_contact_l", label: "Contact L", pose: "OPPOSITE side: LEFT leg forward heel touching ground (closer or clearly leading opposite to frame 0), RIGHT leg trailing back pushing off, RIGHT arm swung forward, LEFT arm swung back" },
        { slot: "walk_down_l", label: "Down L", pose: "OPPOSITE side: weight absorbing DOWN on bent LEFT knee under torso, RIGHT foot lifting behind, head at LOWEST height of walk cycle" },
        { slot: "walk_passing_l", label: "Passing L", pose: "OPPOSITE side: LEFT leg straight supporting weight vertically, RIGHT knee passing beside LEFT knee swinging forward, arms near sides" },
        { slot: "walk_up_l", label: "Up/Push L", pose: "OPPOSITE side: pushing UP high on ball of LEFT foot, RIGHT knee extending forward ahead of body, head at HIGHEST point of walk cycle" },
      ],
    },
    "run-8": {
      id: "run-8",
      clipName: "run",
      label: "8-Frame Dynamic Sprint Cycle",
      cols: 4,
      rows: 2,
      frames: 8,
      fps: 15,
      loop: true,
      aspect: "2:1",
      isLocomotion: true,
      framing: "aggressive forward-leaning side-3/4 sprint cycle facing RIGHT (high energy, pumping elbows, billowing scarf/coat)",
      poses: [
        { slot: "run_contact_r", label: "Contact R", pose: "forward-leaning sprint landing, RIGHT foot striking ahead, LEFT leg coiled behind, LEFT arm driving forward, RIGHT arm pulled back" },
        { slot: "run_drive_r", label: "Drive/Squash R", pose: "low coiled sprint compression, RIGHT knee deeply bent under hips absorbing impact, head lowest, torso leaning sharply forward" },
        { slot: "run_push_r", label: "Push-Off R", pose: "explosive forward thrust off RIGHT toes, RIGHT leg fully extended back straight, LEFT knee driving high up in front, arms pumping wide" },
        { slot: "run_flight_r", label: "Flight R", pose: "airborne suspension phase both feet clearly OFF ground, LEFT leg reaching far forward, RIGHT foot kicked up behind hip, coat/hair streaming horizontally" },
        { slot: "run_contact_l", label: "Contact L", pose: "OPPOSITE stride: forward-leaning sprint landing, LEFT foot striking ahead, RIGHT leg coiled behind, RIGHT arm driving forward" },
        { slot: "run_drive_l", label: "Drive/Squash L", pose: "OPPOSITE stride: low coiled compression, LEFT knee deeply bent under hips, head lowest, weapon swept safely low" },
        { slot: "run_push_l", label: "Push-Off L", pose: "OPPOSITE stride: explosive thrust off LEFT toes, LEFT leg fully extended back straight, RIGHT knee driving high in front" },
        { slot: "run_flight_l", label: "Flight L", pose: "OPPOSITE stride: airborne suspension phase both feet OFF ground, RIGHT leg reaching far forward, LEFT foot kicked up behind hip" },
      ],
    },
    "walk-6": {
      id: "walk-6",
      clipName: "walk",
      label: "6-Frame Walk Cycle",
      cols: 3,
      rows: 2,
      frames: 6,
      fps: 10,
      loop: true,
      aspect: "3:2",
      isLocomotion: true,
      framing: "relaxed upright side-3/4 walk cycle facing RIGHT",
      poses: [
        { slot: "walk_0", label: "Contact R", pose: "RIGHT leg forward heel touching, LEFT leg back pushing off, LEFT arm forward" },
        { slot: "walk_1", label: "Passing R", pose: "RIGHT leg straight under hips, LEFT knee passing forward, head slightly higher" },
        { slot: "walk_2", label: "Up/Reach R", pose: "pushing up on RIGHT toes, LEFT leg swinging ahead" },
        { slot: "walk_3", label: "Contact L", pose: "OPPOSITE: LEFT leg forward heel touching, RIGHT leg back pushing off, RIGHT arm forward" },
        { slot: "walk_4", label: "Passing L", pose: "OPPOSITE: LEFT leg straight under hips, RIGHT knee passing forward" },
        { slot: "walk_5", label: "Up/Reach L", pose: "OPPOSITE: pushing up on LEFT toes, RIGHT leg swinging ahead" },
      ],
    },
    "run-6": {
      id: "run-6",
      clipName: "run",
      label: "6-Frame Sprint Cycle",
      cols: 3,
      rows: 2,
      frames: 6,
      fps: 13,
      loop: true,
      aspect: "3:2",
      isLocomotion: true,
      framing: "aggressive forward-leaning side-3/4 sprint cycle facing RIGHT",
      poses: [
        { slot: "run_0", label: "Contact R", pose: "sprint landing RIGHT foot forward, LEFT leg behind, forward torso lean" },
        { slot: "run_1", label: "Push R", pose: "explosive push off RIGHT toes, LEFT knee driving high" },
        { slot: "run_2", label: "Flight R", pose: "airborne stride LEFT leg reaching forward, RIGHT foot kicked back" },
        { slot: "run_3", label: "Contact L", pose: "OPPOSITE: sprint landing LEFT foot forward, RIGHT leg behind" },
        { slot: "run_4", label: "Push L", pose: "OPPOSITE: explosive push off LEFT toes, RIGHT knee driving high" },
        { slot: "run_5", label: "Flight L", pose: "OPPOSITE: airborne stride RIGHT leg reaching forward, LEFT foot kicked back" },
      ],
    },
    "idle-4": {
      id: "idle-4",
      clipName: "idle",
      label: "4-Frame Breathing Idle",
      cols: 2,
      rows: 2,
      frames: 4,
      fps: 5,
      loop: true,
      aspect: "1:1",
      isLocomotion: false,
      framing: "alert combat idle breathing loop facing RIGHT",
      poses: [
        { slot: "idle_0", label: "Neutral", pose: "alert combat stance, shoulders relaxed, feet planted" },
        { slot: "idle_1", label: "Inhale", pose: "subtle chest lift inhale, slight knee straighten, scarf/hair slightly lifted" },
        { slot: "idle_2", label: "Apex", pose: "calm full breath pause, weapon angled slightly higher" },
        { slot: "idle_3", label: "Exhale", pose: "soft exhale settle, shoulders slightly lowered, knees slightly more bent" },
      ],
    },
    "slash-6": {
      id: "slash-6",
      clipName: "slash",
      label: "6-Frame Slash Attack",
      cols: 3,
      rows: 2,
      frames: 6,
      fps: 15,
      loop: false,
      aspect: "3:2",
      isLocomotion: false,
      framing: "committed melee attack anticipation-impact-recovery facing RIGHT (NO loose energy arcs)",
      poses: [
        { slot: "slash_0", label: "Coil", pose: "early anticipation crouch coiling torso back" },
        { slot: "slash_1", label: "Windup Peak", pose: "weapon pulled all the way back behind shoulder at maximum tension" },
        { slot: "slash_2", label: "Swing Mid", pose: "explosive forward lunge swinging weapon mid-arc right" },
        { slot: "slash_3", label: "Impact", pose: "full extension committed follow-through forward strike" },
        { slot: "slash_4", label: "Settle", pose: "overshoot follow-through decelerating front knee bent low" },
        { slot: "slash_5", label: "Recover", pose: "recovering back toward alert combat stance" },
      ],
    },
    "blink-4": {
      id: "blink-4",
      clipName: "blink",
      label: "4-Frame Blink Dash",
      cols: 2,
      rows: 2,
      frames: 4,
      fps: 14,
      loop: false,
      aspect: "1:1",
      isLocomotion: false,
      framing: "explosive forward dash teleport sequence facing RIGHT",
      poses: [
        { slot: "blink_0", label: "Crouch Charge", pose: "deep compressed crouch coiled tight ready to launch" },
        { slot: "blink_1", label: "Launch", pose: "horizontal streaking forward lunge pushing off back foot" },
        { slot: "blink_2", label: "Brake", pose: "front boot skidding forward absorbing momentum, scarf whipping ahead" },
        { slot: "blink_3", label: "Snap Ready", pose: "snapping upright into fierce alert ready stance" },
      ],
    },
    "jump-4": {
      id: "jump-4",
      clipName: "jump",
      label: "4-Frame Jump Arc",
      cols: 2,
      rows: 2,
      frames: 4,
      fps: 10,
      loop: false,
      aspect: "1:1",
      isLocomotion: false,
      framing: "side-3/4 jump takeoff-apex-descent-land facing RIGHT",
      poses: [
        { slot: "jump_0", label: "Takeoff", pose: "springing upward front knee driving up back toe pointing down" },
        { slot: "jump_1", label: "Apex Tuck", pose: "compact airborne tuck near peak of leap, coat billowing up" },
        { slot: "jump_2", label: "Descent", pose: "legs extending downward preparing to meet ground, arms balancing" },
        { slot: "jump_3", label: "Landing Squash", pose: "knees bent low absorbing landing impact firmly on ground" },
      ],
    },
    "glide-4": {
      id: "glide-4",
      clipName: "glide",
      label: "4-Frame Airborne Glide",
      cols: 2,
      rows: 2,
      frames: 4,
      fps: 6,
      loop: true,
      aspect: "1:1",
      isLocomotion: false,
      framing: "smooth airborne gliding side-3/4 pose facing RIGHT — body leaned aerodynamically forward ~30 degrees suspended in mid-air, legs trailing smoothly behind together with knees slightly bent and toes pointed back, arms braced cleanly forward gripping harness straps/controls (NO feet planted on ground, NO standing pose!)",
      poses: [
        { slot: "glide_0", label: "Glide Steady", pose: "aerodynamic forward glide lean suspended in mid-air, legs trailing back together toes pointed, scarf/coat streaming straight back in steady wind" },
        { slot: "glide_1", label: "Wind Lift", pose: "same suspended mid-air glide lean with wind wave ripple mid-crest through scarf/coat hem, slight buoyant chest lift, calm focused gaze ahead" },
        { slot: "glide_2", label: "Air Bank", pose: "same suspended mid-air glide lean with gentle 3-degree forward dip banking on air current, coat/scarf rippling smoothly at tail" },
        { slot: "glide_3", label: "Trim Recover", pose: "smooth buoyant recovery returning toward neutral glide trim suspended in mid-air, scarf/coat tail lifting softly, loops back to frame 0" },
      ],
    },
    "talk-4": {
      id: "talk-4",
      clipName: "talk",
      label: "4-Frame Dialogue Talk Cycle",
      cols: 2,
      rows: 2,
      frames: 4,
      fps: 8,
      loop: true,
      aspect: "1:1",
      isLocomotion: false,
      framing: "expressive side-3/4 standing conversation talk cycle facing RIGHT — planted feet, lively hand gestures, clear jaw/head emphasis, natural weight shift",
      poses: [
        { slot: "talk_0", label: "Neutral Beat", pose: "relaxed conversational stance facing RIGHT, mouth slightly parted beginning a sentence, one hand lifted chest-high" },
        { slot: "talk_1", label: "Gesture Open", pose: "expressive open-palm hand gesture forward emphasizing a key point, eyebrows raised, head leaning slightly forward, mouth open talking" },
        { slot: "talk_2", label: "Weight Shift", pose: "natural weight shift onto back heel, head tilting slightly up with confident grin, gesturing hand lowered slightly mid-phrase" },
        { slot: "talk_3", label: "Emphasis Nod", pose: "quick emphatic head nod forward, pointing or cupped hand accenting syllable, mouth closing gently toward loop back to frame 0" },
      ],
    },
    "react-4": {
      id: "react-4",
      clipName: "react",
      label: "4-Frame Expressive Reaction",
      cols: 2,
      rows: 2,
      frames: 4,
      fps: 10,
      loop: false,
      aspect: "1:1",
      isLocomotion: false,
      framing: "punchy comedic reaction beat facing RIGHT — big readable silhouette changes for Shorts reactions",
      poses: [
        { slot: "react_0", label: "Surprise Recoil", pose: "sharp surprised recoil leaning back, eyes wide, shoulders raised, hands thrown slightly up in shock" },
        { slot: "react_1", label: "Double-Take", pose: "snapping head forward squinting in disbelief double-take, torso leaning right, hand near chin or brow" },
        { slot: "react_2", label: "Laugh / Grin", pose: "bright amused laugh/grin tilting head slightly back, relaxed shoulders, one hand chuckling near chest" },
        { slot: "react_3", label: "Deadpan Settle", pose: "flat deadpan recovery stance facing RIGHT, unimpressed calm blink, arms settled comfortably" },
      ],
    },
    "point-4": {
      id: "point-4",
      clipName: "point",
      label: "4-Frame Pointed Reveal",
      cols: 2,
      rows: 2,
      frames: 4,
      fps: 10,
      loop: false,
      aspect: "1:1",
      isLocomotion: false,
      framing: "side-3/4 callout reveal gesture facing RIGHT — anticipation, crisp pointing arm, hold, settle",
      poses: [
        { slot: "point_0", label: "Callout Anticipation", pose: "pulling elbow back slightly twisting torso away to wind up a big pointing gesture, eyes locked right" },
        { slot: "point_1", label: "Pointed Reveal", pose: "dynamic lunge extending front arm straight RIGHT pointing clearly at target, excited expression, crisp silhouette" },
        { slot: "point_2", label: "Emphatic Hold", pose: "holding the pointed reveal steady with slight chin lift and raised brow, scarf/hair trailing forward" },
        { slot: "point_3", label: "Settle", pose: "smoothly lowering pointing arm back toward confident neutral stance facing RIGHT" },
      ],
    },
    "sit-idle-4": {
      id: "sit-idle-4",
      clipName: "sit-idle",
      label: "4-Frame Seated Conversation Loop",
      cols: 2,
      rows: 2,
      frames: 4,
      fps: 4,
      loop: true,
      aspect: "1:1",
      isLocomotion: false,
      framing: "relaxed side-3/4 seated posture facing RIGHT (bench/workbench/campfire conversation pose, NO bench drawn behind character)",
      poses: [
        { slot: "sit_idle_0", label: "Seated Neutral", pose: "seated upright knees bent together feet planted level below, hands resting comfortably on knees, alert calm gaze" },
        { slot: "sit_idle_1", label: "Lean In", pose: "seated leaning forward slightly with interested expression, forearms resting closer to knees, slight chest lift" },
        { slot: "sit_idle_2", label: "Nod Gesture", pose: "seated gentle listening nod, one hand lifting casually in conversation, relaxed smile" },
        { slot: "sit_idle_3", label: "Relaxed Exhale", pose: "seated soft exhale settling back upright comfortably, hands returning to lap ready to loop to frame 0" },
      ],
    },
    "stalk-6": {
      id: "stalk-6",
      clipName: "stalk",
      label: "6-Frame Cautious Stalk / Creep",
      cols: 3,
      rows: 2,
      frames: 6,
      fps: 8,
      loop: true,
      aspect: "3:2",
      isLocomotion: true,
      framing: "low-slung cautious stalking side profile facing RIGHT — smooth deliberate creeping strides distinct from a fast run",
      poses: [
        { slot: "stalk_0", label: "Stalk Plant F", pose: "crouched low stalking stance, front foot reaching carefully forward, body tense and close to ground, eyes locked right" },
        { slot: "stalk_1", label: "Stalk Shift", pose: "weight sliding smoothly onto planted front limb, torso low and level, rear limb lifting lightly off ground" },
        { slot: "stalk_2", label: "Stalk Pass", pose: "compact crouched passing pose, mid-stride low balance, tail/spine poised steadily behind" },
        { slot: "stalk_3", label: "Stalk Plant Alt", pose: "opposite front limb stepping cautiously forward, body coiled low ready to pounce or retreat" },
        { slot: "stalk_4", label: "Stalk Drift", pose: "opposite weight transfer keeping head level and locked on target, trailing paw peeling off ground" },
        { slot: "stalk_5", label: "Stalk Gather", pose: "collecting feet low underneath center of mass, poised to flow seamlessly back to frame 0" },
      ],
    },
    "howl-4": {
      id: "howl-4",
      clipName: "howl",
      label: "4-Frame Rearing Howl / Victory Sequence",
      cols: 2,
      rows: 2,
      frames: 4,
      fps: 6,
      loop: false,
      aspect: "1:1",
      isLocomotion: false,
      framing: "dramatic side-3/4 rearing-up vocalization sequence facing RIGHT — gather, rise, skyward howl, proud hold",
      poses: [
        { slot: "howl_0", label: "Gather Low", pose: "gathering crouch leaning slightly back preparing to rear up, chest coiled, ears alert forward" },
        { slot: "howl_1", label: "Rising Up", pose: "pushing up tall onto hind legs, front paws tucking up near chest, chin lifting skyward" },
        { slot: "howl_2", label: "Skyward Howl", pose: "standing tall on hind legs, head thrown straight back mouth wide open howling powerfully toward the sky, eyes squinted with triumph" },
        { slot: "howl_3", label: "Proud Hold", pose: "holding triumphant upright stance with chest puffed, chin lifted high glowing with calm pride" },
      ],
    },
    "closeup-react-4": {
      id: "closeup-react-4",
      clipName: "closeup",
      label: "4-Frame Tight 3/4 Close-Up Reactions",
      cols: 2,
      rows: 2,
      frames: 4,
      fps: 6,
      loop: false,
      aspect: "1:1",
      isLocomotion: false,
      framing: "tight 3/4 front close-up head-and-shoulders portrait facing slightly RIGHT — big cinematic facial acting filling 70-85% of each cell",
      poses: [
        { slot: "cu_shock", label: "Shock / Recoil", pose: "wide startled eyes, ears pulled back slightly, wrinkled snout/brow in sudden sting surprise" },
        { slot: "cu_grit", label: "Fearless Grit", pose: "determined narrowed eyes, fierce brave glare forward, gritting jaw shaking off impact" },
        { slot: "cu_bliss", label: "Calm Bliss", pose: "serene half-closed smiling eyes, peaceful relaxed brow, soft tranquil painkiller calm" },
        { slot: "cu_triumph", label: "Triumphant Howl", pose: "head tilted upward, open-mouth victorious howl/grin, sparkling bright confident expression" },
      ],
    },
    "clash-4": {
      id: "clash-4",
      clipName: "clash",
      label: "4-Frame Paired Two-Character Clash",
      cols: 2,
      rows: 2,
      frames: 4,
      fps: 10,
      loop: false,
      aspect: "1:1",
      isLocomotion: false,
      framing: "two characters physically interacting together in one unbroken side-view frame — attacker on LEFT facing right, defender on RIGHT facing left",
      poses: [
        { slot: "clash_0", label: "Lunge Contact", pose: "attacker lunges sharply right reaching directly toward defender's vulnerable target/tail as defender braces" },
        { slot: "clash_1", label: "Grip & Clamp", pose: "physical contact peak: attacker firmly grabs/clamps defender in tight grip while defender recoils startled" },
        { slot: "clash_2", label: "Grapple Struggle", pose: "tight locked struggle pinning defender down, intense overlapping silhouettes and crisp action tension" },
        { slot: "clash_3", label: "Break & Plant", pose: "attacker holds dominant stance while defender pulls back stunned into defensive recoil" },
      ],
    },
  };

  function getMovesetPreset(presetId) {
    return MOVESET_PRESETS[presetId] || null;
  }

  const STYLE_PACKS = {
    "boston-bastion-ink": {
      id: "boston-bastion-ink",
      label: "Boston × Bastion Ink",
      prompt:
        "hand-painted 2D action RPG game sprite, grounded Boston industrial realism blended with Bastion craft, bold dark charcoal ink outlines, rich cel-shaded midtones, warm directional rim highlight, crisp readable silhouette at small scale",
      negative:
        "no 3D render, no photorealism, no blurry smudge, no soft glow halo into background, no text, no watermarks, no UI borders",
    },
    "arcade-cel-bold": {
      id: "arcade-cel-bold",
      label: "Arcade Cel Bold",
      prompt:
        "classic 1990s hand-drawn arcade fighter cel animation sprite, razor-sharp variable-weight black ink lineart, punchy 2-tone cel shading, vivid readable palette, dynamic squash-and-stretch comic silhouette",
      negative:
        "no 3D CGI, no muddy gradients, no text, no labels, no speedline box borders",
    },
    "paper-craft-cel": {
      id: "paper-craft-cel",
      label: "Paper-Craft Gouache Cel",
      prompt:
        "charming hand-painted storybook gouache and cut-paper layered 2D animation cel, subtle warm paper grain texture, clean crisp outer contour, friendly bold shapes, flat even studio lighting",
      negative:
        "no glossy plastic 3D, no dark gritty noise, no text, no borders",
    },
    "pixel-hi-bit": {
      id: "pixel-hi-bit",
      label: "Hi-Bit Pixel Cel",
      prompt:
        "modern hi-bit pixel art game sprite with clean intentional pixel clusters, dark colored selective outline, tight 16-color shading ramp, crisp readable proportions",
      negative:
        "no blurry anti-aliasing, no soft airbrush gradients, no mixels, no text, no borders",
    },
  };

  const CEL_TEMPLATES = {
    "hero-12": {
      id: "hero-12",
      label: "Hero Combatant (12f)",
      frameCount: 12,
      anchorMode: "bottom-center",
      anchorX: 0.5,
      anchorY: 0.92,
      normalizeMode: "pose-budget",
      uprightFrames: [0, 1, 2, 3, 4, 5],
      crouchFrames: [7],
      airFrames: [6, 11],
      attackFrames: [8, 9],
      hitFrames: [10],
      sheetAFraming: "standing upright side-3/4 view facing RIGHT",
      sheetBFraming: "dynamic action side-3/4 view facing RIGHT",
      frames: [
        { idx: 0, slot: "idle_a", label: "Idle Neutral", pose: "relaxed alert combat stance, feet planted firmly on ground, weapon held ready at side" },
        { idx: 1, slot: "idle_b", label: "Idle Breath", pose: "subtle exhale combat stance, shoulders slightly lowered, knees slightly more bent, jacket/hair lightly shifted" },
        { idx: 2, slot: "run_contact_r", label: "Run Contact R", pose: "dynamic sprint contact pose leaning forward, RIGHT foot stretched forward heel touching ground, LEFT leg extended back pushing off, arms pumping hard" },
        { idx: 3, slot: "run_pass_r", label: "Run Passing R", pose: "mid-stride sprint passing pose, RIGHT knee planted directly under torso supporting weight, LEFT knee driving upward tucked forward, torso lifted slightly" },
        { idx: 4, slot: "run_contact_l", label: "Run Contact L", pose: "opposite sprint contact pose leaning forward, LEFT foot stretched forward heel touching ground, RIGHT leg extended back pushing off, opposite arm swung forward" },
        { idx: 5, slot: "run_pass_l", label: "Run Passing L", pose: "opposite mid-stride sprint passing pose, LEFT knee planted directly under torso supporting weight, RIGHT knee driving upward tucked forward, coat/hair trailing behind" },
        { idx: 6, slot: "jump_air", label: "Jump / Air", pose: "airborne leap pose tucked energetically mid-air, front knee raised, back leg trailing, coat/scarf billowing upward, weapon braced" },
        { idx: 7, slot: "dash_crouch", label: "Dash / Crouch", pose: "low explosive forward blink-dash lunge crouch, torso horizontal leaned deeply forward, one hand braced low, weapon swept back tightly" },
        { idx: 8, slot: "attack_windup", label: "Attack Windup", pose: "coiled anticipation windup before strike, torso twisted away pulling weapon far back behind shoulder, front foot planted firmly, fierce focused expression" },
        { idx: 9, slot: "attack_swing", label: "Attack Swing", pose: "full committed forward follow-through strike lunge, weapon swung forward across body toward right edge, crisp dynamic silhouette (weapon only, NO loose floating particles or text)" },
        { idx: 10, slot: "hit_recoil", label: "Hit Recoil", pose: "knockback hurt stagger recoiling backward to the left, head tilted back, guard broken, arms thrown slightly outward, eyes wincing" },
        { idx: 11, slot: "glide_victory", label: "Glide / Flourish", pose: "confident heroic flourish or poised glide pose, chest open, weapon held aloft or angled proudly, scarf/coat swept dramatically" },
      ],
      clips: {
        idle: { frames: [0, 1], fps: 4, loop: true },
        walk: { frames: [2, 3, 4, 5], fps: 7, loop: true },
        run: { frames: [2, 3, 4, 5], fps: 12, loop: true },
        jump: { frames: [6], fps: 1, loop: false },
        glide: { frames: [6, 11], fps: 5, loop: true },
        blink: { frames: [7, 7, 6, 1], fps: 12, loop: false },
        slash: { frames: [8, 9, 9, 1], fps: 12, loop: false },
        attack: { frames: [8, 9, 9, 0], fps: 12, loop: false },
        hit: { frames: [10], fps: 1, loop: false },
        victory: { frames: [11, 1], fps: 4, loop: true },
      },
      motionCheckFrames: [2, 3, 4, 5],
      onionSkinFrames: [2, 3, 4, 5],
    },
    "enemy-12": {
      id: "enemy-12",
      label: "Enemy Combatant (12f)",
      frameCount: 12,
      anchorMode: "bottom-center",
      anchorX: 0.5,
      anchorY: 0.92,
      normalizeMode: "pose-budget",
      uprightFrames: [0, 1, 2, 3, 4, 5],
      crouchFrames: [7],
      airFrames: [6],
      attackFrames: [8, 9],
      hitFrames: [10, 11],
      sheetAFraming: "menacing side-3/4 combat view facing RIGHT",
      sheetBFraming: "aggressive attack & recoil side-3/4 view facing RIGHT",
      frames: [
        { idx: 0, slot: "idle_a", label: "Idle Menace", pose: "ready hostile combat idle stance, menacing silhouette" },
        { idx: 1, slot: "idle_b", label: "Idle Breath", pose: "inhale tension idle stance, hunched slightly lower, head jutting forward" },
        { idx: 2, slot: "stalk_contact_r", label: "Stalk Contact R", pose: "advancing stride right foot forward, leaning toward target" },
        { idx: 3, slot: "stalk_pass_r", label: "Stalk Pass R", pose: "advancing mid-stride passing pose, weight over right leg" },
        { idx: 4, slot: "stalk_contact_l", label: "Stalk Contact L", pose: "advancing stride left foot forward, opposite arm extended" },
        { idx: 5, slot: "stalk_pass_l", label: "Stalk Pass L", pose: "advancing mid-stride passing pose, weight over left leg" },
        { idx: 6, slot: "leap_air", label: "Leap / Lunge", pose: "airborne pounce or heavy jump forward toward right" },
        { idx: 7, slot: "charge_crouch", label: "Charge Telegraph", pose: "low coiled telegraph crouch before charging forward" },
        { idx: 8, slot: "windup", label: "Attack Windup", pose: "drawn-back telegraph raising weapon/claws high behind shoulder" },
        { idx: 9, slot: "strike", label: "Strike Impact", pose: "full lunging strike swing forward to the right" },
        { idx: 10, slot: "hurt", label: "Hurt Stagger", pose: "staggered backward recoil after taking damage" },
        { idx: 11, slot: "ko_drop", label: "KO Crumple", pose: "crumpled defeated knees-buckling collapse pose low near ground" },
      ],
      clips: {
        idle: { frames: [0, 1], fps: 4, loop: true },
        walk: { frames: [2, 3, 4, 5], fps: 7, loop: true },
        run: { frames: [2, 3, 4, 5], fps: 10, loop: true },
        charge: { frames: [7, 2, 4, 6], fps: 12, loop: true },
        attack: { frames: [8, 9, 9, 0], fps: 11, loop: false },
        hit: { frames: [10], fps: 1, loop: false },
        ko: { frames: [10, 11], fps: 6, loop: false },
      },
      motionCheckFrames: [2, 3, 4, 5],
      onionSkinFrames: [2, 3, 4, 5],
    },
    "flyer-12": {
      id: "flyer-12",
      label: "Winged / Hovering Flyer (12f)",
      frameCount: 12,
      anchorMode: "center",
      anchorX: 0.5,
      anchorY: 0.5,
      normalizeMode: "global-center",
      uprightFrames: [0, 1, 2, 3, 4, 5],
      crouchFrames: [],
      airFrames: [0, 1, 2, 3, 4, 5, 6, 7],
      attackFrames: [8, 9],
      hitFrames: [10],
      sheetAFraming: "airborne side-3/4 flight view facing RIGHT, no ground line",
      sheetBFraming: "swoop attack & hover side-3/4 flight view facing RIGHT",
      frames: [
        { idx: 0, slot: "flap_up", label: "Wing Up", pose: "wings fully raised at top of upstroke, body slightly dipped" },
        { idx: 1, slot: "flap_mid_down", label: "Wing Mid Down", pose: "wings sweeping strongly downward mid-stroke, body rising" },
        { idx: 2, slot: "flap_down", label: "Wing Down", pose: "wings swept all the way down beneath body at full thrust" },
        { idx: 3, slot: "flap_mid_up", label: "Wing Mid Up", pose: "wings folding softly upward for recovery stroke" },
        { idx: 4, slot: "glide_a", label: "Glide A", pose: "wings spread wide angled forward soaring sleekly" },
        { idx: 5, slot: "glide_b", label: "Glide B", pose: "wings slightly tilted banking right, tail trailing" },
        { idx: 6, slot: "dart_tuck", label: "Dart Tuck", pose: "wings swept tightly back into high-speed bullet dive dart" },
        { idx: 7, slot: "hover_brace", label: "Hover Brake", pose: "body tilted upright flaring wings forward to air-brake" },
        { idx: 8, slot: "attack_windup", label: "Swoop Windup", pose: "pulled back flaring high before dive strike" },
        { idx: 9, slot: "attack_strike", label: "Swoop Strike", pose: "nose-forward lunging strike talons/beak/beam aiming right" },
        { idx: 10, slot: "hit_recoil", label: "Hit Recoil", pose: "knocked crooked tumbling backward wings uneven" },
        { idx: 11, slot: "flare", label: "Threat Flare", pose: "intimidating full wingspan flare facing forward-right" },
      ],
      clips: {
        idle: { frames: [0, 1, 2, 3], fps: 10, loop: true },
        run: { frames: [4, 5, 6, 5], fps: 12, loop: true },
        walk: { frames: [0, 1, 2, 3], fps: 8, loop: true },
        attack: { frames: [8, 9, 6, 0], fps: 12, loop: false },
        hit: { frames: [10], fps: 1, loop: false },
      },
      motionCheckFrames: [0, 1, 2, 3],
      onionSkinFrames: [0, 1, 2, 3],
    },
    "quadruped-12": {
      id: "quadruped-12",
      label: "Quadruped Creature (12f)",
      frameCount: 12,
      anchorMode: "bottom-center",
      anchorX: 0.5,
      anchorY: 0.92,
      normalizeMode: "pose-budget",
      uprightFrames: [0, 1, 2, 3, 4, 5],
      crouchFrames: [7],
      airFrames: [6],
      attackFrames: [8, 9],
      hitFrames: [10],
      sheetAFraming: "side-profile four-legged stance facing RIGHT",
      sheetBFraming: "dynamic pounce & bite side view facing RIGHT",
      frames: [
        { idx: 0, slot: "idle_a", label: "Idle Alert", pose: "standing alert on four paws, ears/head forward, tail curved" },
        { idx: 1, slot: "idle_b", label: "Idle Breath", pose: "relaxed crouch breath, chest lowered slightly, tail shifted" },
        { idx: 2, slot: "gallop_gather", label: "Gallop Gather", pose: "all four legs tucked tightly beneath arched spine" },
        { idx: 3, slot: "gallop_extend_f", label: "Gallop Reach", pose: "front legs reaching far forward, back legs coiled" },
        { idx: 4, slot: "gallop_bound", label: "Gallop Drive", pose: "front paws planted pulling forward, hind legs kicking back wide" },
        { idx: 5, slot: "gallop_suspend", label: "Gallop Suspend", pose: "full extended horizontal airborne stride legs stretched out" },
        { idx: 6, slot: "pounce_air", label: "Pounce Air", pose: "arcing leap upward claws outstretched forward" },
        { idx: 7, slot: "stalk_crouch", label: "Stalk Crouch", pose: "belly low close to ground coiled ready to spring" },
        { idx: 8, slot: "attack_windup", label: "Rear Windup", pose: "front paws lifted rearing up slightly jaws parted" },
        { idx: 9, slot: "attack_bite", label: "Lunge Bite", pose: "snapping forward bite lunge jaws wide open to the right" },
        { idx: 10, slot: "hit_recoil", label: "Hurt Recoil", pose: "flinching back ears pinned paws skidding" },
        { idx: 11, slot: "howl_proud", label: "Alert Bark", pose: "head raised chin up triumphant bark/howl pose" },
      ],
      clips: {
        idle: { frames: [0, 1], fps: 4, loop: true },
        walk: { frames: [2, 3, 4, 5], fps: 7, loop: true },
        run: { frames: [2, 3, 4, 5], fps: 12, loop: true },
        jump: { frames: [6], fps: 1, loop: false },
        attack: { frames: [8, 9, 7, 0], fps: 12, loop: false },
        hit: { frames: [10], fps: 1, loop: false },
      },
      motionCheckFrames: [2, 3, 4, 5],
      onionSkinFrames: [2, 3, 4, 5],
    },
    "vfx-burst-12": {
      id: "vfx-burst-12",
      label: "One-Shot VFX Burst (12f)",
      frameCount: 12,
      anchorMode: "center",
      anchorX: 0.5,
      anchorY: 0.5,
      normalizeMode: "global-sheet",
      uprightFrames: [4, 5, 6],
      crouchFrames: [],
      airFrames: [],
      attackFrames: [],
      hitFrames: [],
      isVfx: true,
      sheetAFraming: "isolated centered effect on pure flat chroma green, NO character",
      sheetBFraming: "isolated centered effect dissipating on pure flat chroma green, NO character",
      frames: [
        { idx: 0, slot: "fx_00", label: "Ignition Spark", pose: "tiny crisp ignition spark core, about 18% of cell width" },
        { idx: 1, slot: "fx_01", label: "Flash Onset", pose: "sharp emerging energy arc/ring growing quickly, about 38% of cell" },
        { idx: 2, slot: "fx_02", label: "Expand Early", pose: "sweeping bold crescent/burst building momentum, about 58% of cell" },
        { idx: 3, slot: "fx_03", label: "Expand Mid", pose: "dynamic high-energy expanding shape with thick comic tapers, about 74% of cell" },
        { idx: 4, slot: "fx_04", label: "Peak Build", pose: "nearly full scale intense core flash and sweeping blade/ring edges, about 85% of cell" },
        { idx: 5, slot: "fx_05", label: "Peak Impact", pose: "maximum dramatic peak frame with crisp cel highlights and bold outer ink shape, about 88% of cell" },
        { idx: 6, slot: "fx_06", label: "Peak Release", pose: "widening hollow center breaking into sharp tapered energy ribbons, about 84% of cell" },
        { idx: 7, slot: "fx_07", label: "Shatter A", pose: "energy arc fracturing into 4-6 crisp cel shards drifting outward" },
        { idx: 8, slot: "fx_08", label: "Shatter B", pose: "smaller separated glowing droplets and thin smoke wisps spreading out" },
        { idx: 9, slot: "fx_09", label: "Fade A", pose: "sparse trailing curved wisps and tiny sparks" },
        { idx: 10, slot: "fx_10", label: "Fade B", pose: "a few delicate tiny fading sparks near outer rim" },
        { idx: 11, slot: "fx_11", label: "Vanish", pose: "almost gone single tiny pinpoint ember in center (5% of cell)" },
      ],
      clips: {
        play: { frames: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], fps: 24, loop: false },
        slow: { frames: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], fps: 12, loop: false },
      },
      motionCheckFrames: [1, 3, 5, 7],
      onionSkinFrames: [1, 3, 5, 7],
    },
    "vfx-loop-12": {
      id: "vfx-loop-12",
      label: "Looping VFX Cycle (12f)",
      frameCount: 12,
      anchorMode: "center",
      anchorX: 0.5,
      anchorY: 0.5,
      normalizeMode: "global-sheet",
      uprightFrames: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
      crouchFrames: [],
      airFrames: [],
      attackFrames: [],
      hitFrames: [],
      isVfx: true,
      sheetAFraming: "isolated seamless looping effect centered on flat chroma green",
      sheetBFraming: "continuation of seamless looping effect centered on flat chroma green",
      frames: Array.from({ length: 12 }, (_, idx) => ({
        idx,
        slot: `fx_${String(idx).padStart(2, "0")}`,
        label: `Loop Phase ${idx}`,
        pose: `seamless looping energy/flame cycle phase ${idx + 1} of 12 (${Math.round((idx / 12) * 360)} degrees), consistent overall bounding size, crisp bold cel shapes`,
      })),
      clips: {
        play: { frames: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], fps: 12, loop: true },
      },
      motionCheckFrames: [0, 3, 6, 9],
      onionSkinFrames: [0, 3, 6, 9],
    },
    "npc-12": {
      id: "npc-12",
      label: "Non-Combat NPC / Story Character (12f)",
      frameCount: 12,
      anchorMode: "bottom-center",
      anchorX: 0.5,
      anchorY: 0.92,
      normalizeMode: "pose-budget",
      uprightFrames: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      crouchFrames: [11],
      airFrames: [],
      attackFrames: [],
      hitFrames: [],
      sheetAFraming: "friendly upright side-3/4 view facing RIGHT",
      sheetBFraming: "expressive storytelling side-3/4 view facing RIGHT",
      frames: [
        { idx: 0, slot: "idle_a", label: "Idle Neutral", pose: "relaxed standing neutral stance facing RIGHT, feet planted, warm attentive expression" },
        { idx: 1, slot: "idle_b", label: "Idle Breath", pose: "subtle breathing inhale stance, shoulders lifted slightly, gentle weight shift" },
        { idx: 2, slot: "walk_contact_r", label: "Walk Contact R", pose: "relaxed walk RIGHT foot forward heel down, LEFT foot back, LEFT arm swung forward" },
        { idx: 3, slot: "walk_pass_r", label: "Walk Pass R", pose: "relaxed walk mid-stride passing over straight RIGHT leg, LEFT knee swinging forward" },
        { idx: 4, slot: "walk_contact_l", label: "Walk Contact L", pose: "OPPOSITE relaxed walk LEFT foot forward heel down, RIGHT foot back, RIGHT arm swung forward" },
        { idx: 5, slot: "walk_pass_l", label: "Walk Pass L", pose: "OPPOSITE relaxed walk mid-stride passing over straight LEFT leg, RIGHT knee swinging forward" },
        { idx: 6, slot: "talk_a", label: "Talk Gesture Open", pose: "speaking expressively with open hand raised chest-high, mouth open, leaning slightly forward" },
        { idx: 7, slot: "talk_b", label: "Talk Emphasis", pose: "speaking emphasis nod, gesturing with other hand, eyebrows lifted, slight weight shift" },
        { idx: 8, slot: "react_surprise", label: "React Surprise", pose: "surprised recoil leaning slightly back, wide eyes, hands lifted near shoulders" },
        { idx: 9, slot: "react_laugh", label: "React Laugh", pose: "warm amused grin/laugh, head tilted slightly back, relaxed open posture" },
        { idx: 10, slot: "point_reveal", label: "Point Reveal", pose: "pointing arm extended clearly RIGHT calling attention to something ahead" },
        { idx: 11, slot: "sit_idle", label: "Sit Idle", pose: "relaxed seated conversation pose knees bent level feet flat, hands resting on knees" },
      ],
      clips: {
        idle: { frames: [0, 1], fps: 4, loop: true },
        walk: { frames: [2, 3, 4, 5], fps: 8, loop: true },
        talk: { frames: [6, 7, 0, 7], fps: 8, loop: true },
        react: { frames: [8, 9, 0], fps: 8, loop: false },
        point: { frames: [0, 10, 10, 1], fps: 9, loop: false },
        "sit-idle": { frames: [11, 11], fps: 2, loop: true },
      },
      motionCheckFrames: [2, 3, 4, 5],
      onionSkinFrames: [2, 3, 4, 5],
    },
    "prop-12": {
      id: "prop-12",
      label: "Animated Story Prop (12f)",
      frameCount: 12,
      anchorMode: "center",
      anchorX: 0.5,
      anchorY: 0.5,
      normalizeMode: "global-sheet",
      uprightFrames: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
      crouchFrames: [],
      airFrames: [],
      attackFrames: [],
      hitFrames: [],
      isProp: true,
      sheetAFraming: "isolated centered story prop on pure flat chroma green, NO character",
      sheetBFraming: "isolated centered story prop active & settling on pure flat chroma green, NO character",
      frames: [
        { idx: 0, slot: "prop_idle_0", label: "Rest A", pose: "prop resting neutrally at center, crisp bold silhouette" },
        { idx: 1, slot: "prop_idle_1", label: "Rest B", pose: "subtle idle tilt/gleam shift on prop at center" },
        { idx: 2, slot: "prop_idle_2", label: "Rest C", pose: "gentle counter-sway or highlight pulse on prop" },
        { idx: 3, slot: "prop_pop_0", label: "Pop Anticipation", pose: "slight squash compressing prop ~10% ready to pop" },
        { idx: 4, slot: "prop_pop_1", label: "Pop Stretch", pose: "energetic upward stretch ~112% height popping into focus" },
        { idx: 5, slot: "prop_pop_2", label: "Pop Overshoot", pose: "bouncy overshoot wider slightly settling downward" },
        { idx: 6, slot: "prop_active_0", label: "Active A", pose: "prop activated state phase 1 (lid/dial/filament/glow shifting)" },
        { idx: 7, slot: "prop_active_1", label: "Active B", pose: "prop activated state phase 2 peak readability" },
        { idx: 8, slot: "prop_active_2", label: "Active C", pose: "prop activated state phase 3 subtle recoil" },
        { idx: 9, slot: "prop_settle_0", label: "Settle A", pose: "prop winding down from active peak tilting right" },
        { idx: 10, slot: "prop_settle_1", label: "Settle B", pose: "prop gently countering left slowing down" },
        { idx: 11, slot: "prop_settle_2", label: "Settle Rest", pose: "prop almost settled matching frame 0 rest silhouette" },
      ],
      clips: {
        idle: { frames: [0, 1, 2, 1], fps: 4, loop: true },
        pop: { frames: [3, 4, 5, 0], fps: 12, loop: false },
        active: { frames: [6, 7, 8, 7], fps: 10, loop: true },
        settle: { frames: [9, 10, 11, 0], fps: 10, loop: false },
      },
      motionCheckFrames: [3, 4, 6, 7],
      onionSkinFrames: [3, 4, 6, 7],
    },
  };

  function getTemplate(templateId) {
    return CEL_TEMPLATES[templateId] || CEL_TEMPLATES["hero-12"];
  }

  function getStylePack(styleId) {
    return STYLE_PACKS[styleId] || STYLE_PACKS["boston-bastion-ink"];
  }

  function formatGridInstructions(frameList, startRowLabel) {
    const rows = [
      frameList.slice(0, 3),
      frameList.slice(3, 6),
    ];
    return rows
      .map((row, rIdx) => {
        const label = rIdx === 0 ? startRowLabel[0] : startRowLabel[1];
        const cols = ["Left", "Center", "Right"];
        const cells = row.map((f, cIdx) => `  - ${label} ${cols[cIdx]} (frame ${f.idx} — ${f.label}): ${f.pose}.`).join("\n");
        return cells;
      })
      .join("\n");
  }

  function buildSheetPrompts(spec) {
    const tpl = getTemplate(spec.template || "hero-12");
    const style = getStylePack(spec.stylePack || "boston-bastion-ink");
    const subject = String(spec.subject || spec.id || "character").trim();
    const traits = String(spec.traits || "").trim();
    const weapon = String(spec.weapon || "").trim();
    const guardrails = String(spec.guardrails || "").trim();
    const isVfx = Boolean(tpl.isVfx);

    const commonRules = [
      "OUTPUT LAYOUT: Exact 3 columns × 2 rows sprite sheet grid (6 evenly spaced isolated poses/frames inside a single landscape 3:2 image).",
      "BACKGROUND: Pure, flat, completely uniform solid chroma green #00FF00 everywhere behind and between the 6 cells. NO checkerboard, NO gradients, NO shadows cast on the ground, NO floor line, NO grid divider lines, NO cell boxes, NO labels, NO numbers, NO text of any kind.",
      "SPACING: Generous green margin around EVERY figure inside its own invisible 1/3 × 1/2 cell so limbs/weapons/effects NEVER touch the image border or cross into neighboring cells.",
      `STYLE: ${style.prompt}.`,
      style.negative ? `AVOID: ${style.negative}.` : "",
      isVfx
        ? "NO CHARACTER: Paint ONLY the isolated energy effect itself — crisp cel-shaded solid shapes with clean opaque silhouettes (avoid muddy semi-transparent smog against the green screen)."
        : "CONSISTENCY: EVERY single cell MUST depict the EXACT same character matching the attached reference seed image — identical face, hair, beard/no-beard, clothing colors, proportions, outfit silhouette, and weapon across all 6 cells.",
      guardrails ? `STRICT DO-NOTS: ${guardrails}.` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const identityBlock = [
      `SUBJECT: ${subject}.`,
      traits ? `SIGNATURE DETAILS: ${traits}.` : "",
      weapon ? `WEAPON / PROP: ${weapon}.` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const sheetAFrames = tpl.frames.slice(0, 6);
    const sheetBFrames = tpl.frames.slice(6, 12);

    const sheetA = [
      `Create Sheet A (frames 0–5) of a 12-frame hand-painted game sprite sheet (${tpl.label}), ${tpl.sheetAFraming}.`,
      identityBlock,
      commonRules,
      "EXACT 6 CELL POSES (Top row left→right = frames 0,1,2; Bottom row left→right = frames 3,4,5):",
      formatGridInstructions(sheetAFrames, ["Top Row", "Bottom Row"]),
      isVfx ? "" : "Keep character standing height and head size IDENTICAL across all 6 cells.",
    ]
      .filter(Boolean)
      .join("\n\n");

    const sheetB = [
      `Create Sheet B (frames 6–11) of the SAME 12-frame hand-painted game sprite sheet (${tpl.label}), ${tpl.sheetBFraming}.`,
      "Match the EXACT same character art, colors, outline weight, proportions, and scale from the attached reference seed image AND Sheet A frame 0.",
      identityBlock,
      commonRules,
      "EXACT 6 CELL POSES (Top row left→right = frames 6,7,8; Bottom row left→right = frames 9,10,11):",
      formatGridInstructions(sheetBFrames, ["Top Row", "Bottom Row"]),
      isVfx ? "" : "Keep head size, limb proportions, outfit details, and weapon design IDENTICAL to Sheet A.",
    ]
      .filter(Boolean)
      .join("\n\n");

    function buildRerollPrompt(frameIndex, extraNote) {
      const f = tpl.frames.find((x) => x.idx === Number(frameIndex));
      if (!f) throw new Error(`Invalid frame index ${frameIndex} for template ${tpl.id}`);
      return [
        `Paint a SINGLE isolated sprite frame (frame ${f.idx} — ${f.label}) centered on a pure flat solid chroma green #00FF00 background (square 1:1 image).`,
        "Match the EXACT same character/effect design, colors, proportions, outline weight, and lighting from the attached reference seed image.",
        identityBlock,
        `TARGET POSE: ${f.pose}.`,
        isVfx ? "NO CHARACTER, pure crisp cel effect only." : "Facing RIGHT, side-3/4 view, generous green margin around the entire silhouette, NO ground shadow, NO text, NO borders, NO floor line.",
        `STYLE: ${style.prompt}.`,
        guardrails ? `STRICT DO-NOTS: ${guardrails}.` : "",
        extraNote ? `FIX NOTE: ${extraNote}.` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
    }

    return { sheetA, sheetB, buildRerollPrompt };
  }

  function formatCustomGrid(poses, cols, rows) {
    const colNames = cols === 4 ? ["Col 1 (Far Left)", "Col 2 (Mid-Left)", "Col 3 (Mid-Right)", "Col 4 (Far Right)"]
      : cols === 3 ? ["Left", "Center", "Right"]
      : cols === 2 ? ["Left", "Right"]
      : Array.from({ length: cols }, (_, i) => `Col ${i + 1}`);
    const rowNames = rows === 2 ? ["Top Row", "Bottom Row"] : Array.from({ length: rows }, (_, i) => `Row ${i + 1}`);
    const lines = [];
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const idx = r * cols + c;
        if (idx >= poses.length) break;
        const p = poses[idx];
        lines.push(`  - ${rowNames[r]} ${colNames[c]} (frame ${idx} — ${p.label || p.slot || `F${idx}`}): ${p.pose}.`);
      }
    }
    return lines.join("\n");
  }

  function buildClipPrompt(spec, clipDef) {
    const style = getStylePack((spec && spec.stylePack) || "boston-bastion-ink");
    const preset = clipDef && clipDef.preset ? getMovesetPreset(clipDef.preset) : null;
    const cols = Number((clipDef && clipDef.cols) || (preset && preset.cols) || 4);
    const rows = Number((clipDef && clipDef.rows) || (preset && preset.rows) || 2);
    const frames = Number((clipDef && clipDef.frames) || (preset && preset.frames) || cols * rows);
    const clipName = String((clipDef && clipDef.clipName) || (preset && preset.clipName) || "move");
    const label = String((clipDef && clipDef.label) || (preset && preset.label) || `${frames}-Frame ${clipName}`);
    const framing = String((clipDef && clipDef.framing) || (preset && preset.framing) || `side-3/4 ${clipName} cycle facing RIGHT`);
    const aspect = String((clipDef && clipDef.aspect) || (preset && preset.aspect) || (cols === 4 && rows === 2 ? "2:1" : cols === 3 && rows === 2 ? "3:2" : "1:1"));
    const isLoco = clipDef && clipDef.isLocomotion !== undefined ? Boolean(clipDef.isLocomotion) : Boolean(preset && preset.isLocomotion);
    const poses = (clipDef && Array.isArray(clipDef.poses) && clipDef.poses.length)
      ? clipDef.poses
      : (preset && preset.poses) || Array.from({ length: frames }, (_, i) => ({ slot: `${clipName}_${i}`, label: `Phase ${i}`, pose: `${clipName} animation keyframe ${i + 1} of ${frames}` }));

    const subject = String((spec && (spec.subject || spec.id)) || "character").trim();
    const traits = String((spec && spec.traits) || "").trim();
    const weapon = String((spec && spec.weapon) || "").trim();
    const guardrails = String((spec && spec.guardrails) || "").trim();

    return [
      `Create a single dedicated **${label}** (${frames} frames) sprite sheet, ${framing}.`,
      "Match the EXACT same character face, hair, beard/no-beard, outfit colors, ink weight, proportions, and weapon from the attached reference seed image.",
      `SUBJECT: ${subject}.`,
      traits ? `SIGNATURE DETAILS: ${traits}.` : "",
      weapon ? `WEAPON / PROP: ${weapon}.` : "",
      `OUTPUT LAYOUT: Exact ${cols} columns × ${rows} rows sprite sheet grid (${frames} evenly spaced isolated poses inside a single ${aspect} image).`,
      "BACKGROUND: Pure, flat, completely uniform solid chroma green #00FF00 everywhere behind and between every cell. NO checkerboard, NO gradients, NO ground shadows, NO floor line, NO grid divider lines, NO cell boxes, NO labels, NO numbers, NO text of any kind.",
      "SPACING: Generous solid green margin around EVERY figure inside its invisible grid cell so boots, hands, hair, coats, and weapons NEVER touch image borders or cross into neighboring cells.",
      isLoco ? "STRICT LOCOMOTION ALTERNATION: Row 1 is the FIRST half-stride (RIGHT leg leading). Row 2 MUST be the exact OPPOSITE half-stride (LEFT leg leading) — do NOT repeat Row 1's leading leg! Keep standing head size and baseline height IDENTICAL across all frames (only natural subtle up/down bounce between Contact/Down/Passing/Up poses)." : "Keep head size, limb proportions, and weapon design IDENTICAL across every cell.",
      `STYLE: ${style.prompt}.`,
      style.negative ? `AVOID: ${style.negative}.` : "",
      guardrails ? `STRICT DO-NOTS: ${guardrails}.` : "",
      `EXACT ${frames} CELL POSES (${cols}×${rows}, left→right, top→bottom):`,
      formatCustomGrid(poses, cols, rows),
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  function validateCelManifest(meta) {
    const errors = [];
    if (!meta || typeof meta !== "object") {
      return { ok: false, errors: ["manifest must be an object"] };
    }
    if (meta.schemaVersion !== 1 && meta.schemaVersion !== CEL_SCHEMA_VERSION) {
      errors.push(`schemaVersion must be 1 or ${CEL_SCHEMA_VERSION}, got ${meta.schemaVersion}`);
    }
    if (meta.cols !== undefined && (!Number.isInteger(meta.cols) || meta.cols < 1)) {
      errors.push("cols must be positive int when provided");
    }
    if (meta.rows !== undefined && (!Number.isInteger(meta.rows) || meta.rows < 1)) {
      errors.push("rows must be positive int when provided");
    }
    if (!meta.id || typeof meta.id !== "string") errors.push("missing string id");
    if (!meta.image || typeof meta.image !== "string") errors.push("missing string image");
    if (!Number.isInteger(meta.frameCount) || meta.frameCount < 1) errors.push("frameCount must be positive int");
    if (!Number.isInteger(meta.frameW) || meta.frameW < 16) errors.push("frameW must be int >= 16");
    if (!Number.isInteger(meta.frameH) || meta.frameH < 16) errors.push("frameH must be int >= 16");
    if (!meta.anchor || typeof meta.anchor.x !== "number" || typeof meta.anchor.y !== "number") {
      errors.push("anchor.{x,y} numeric required");
    }
    if (!meta.clips || typeof meta.clips !== "object" || Object.keys(meta.clips).length === 0) {
      errors.push("clips object must be non-empty");
    } else {
      for (const [name, clip] of Object.entries(meta.clips)) {
        if (!Array.isArray(clip.frames) || clip.frames.length === 0) {
          errors.push(`clip "${name}" must have non-empty frames array`);
          continue;
        }
        for (const f of clip.frames) {
          if (!Number.isInteger(f) || f < 0 || f >= meta.frameCount) {
            errors.push(`clip "${name}" references out-of-range frame ${f}`);
          }
        }
        if (!(Number(clip.fps) > 0)) errors.push(`clip "${name}" fps must be > 0`);
      }
    }
    if (meta.motionProfile !== undefined) {
      if (!meta.motionProfile || typeof meta.motionProfile !== "object" || Array.isArray(meta.motionProfile)) {
        errors.push("motionProfile must be an object when provided");
      } else {
        const mp = meta.motionProfile;
        if (mp.strideBodyLengths !== undefined && !(Number(mp.strideBodyLengths) > 0 && Number(mp.strideBodyLengths) <= 4)) {
          errors.push("motionProfile.strideBodyLengths must be in (0, 4]");
        }
        if (mp.moveBurstDuty !== undefined && !(Number(mp.moveBurstDuty) >= 0.05 && Number(mp.moveBurstDuty) <= 1)) {
          errors.push("motionProfile.moveBurstDuty must be in [0.05, 1]");
        }
        if (mp.cycleHz !== undefined && !(Number(mp.cycleHz) > 0 && Number(mp.cycleHz) <= 20)) {
          errors.push("motionProfile.cycleHz must be in (0, 20]");
        }
      }
    }
    if (Array.isArray(meta.frames)) {
      for (let i = 0; i < meta.frames.length; i++) {
        const lm = meta.frames[i] && meta.frames[i].landmarks;
        if (lm === undefined) continue;
        if (!lm || typeof lm !== "object" || Array.isArray(lm)) {
          errors.push(`frames[${i}].landmarks must be an object when provided`);
          continue;
        }
        for (const [k, v] of Object.entries(lm)) {
          if (Array.isArray(v)) {
            if (v.length !== 2 || !Number.isFinite(v[0]) || !Number.isFinite(v[1]) || v[0] < -0.1 || v[0] > 1.1 || v[1] < -0.1 || v[1] > 1.1) {
              errors.push(`frames[${i}].landmarks.${k} must be [u, v] in [-0.1, 1.1]`);
            }
          } else if (typeof v === "number" && !Number.isFinite(v)) {
            errors.push(`frames[${i}].landmarks.${k} must be finite`);
          }
        }
      }
    }
    return { ok: errors.length === 0, errors };
  }

  function validateCastRegistry(registry) {
    const errors = [];
    if (!registry || typeof registry !== "object") {
      return { ok: false, errors: ["cast registry must be an object"] };
    }
    if (registry.schemaVersion !== 1) {
      errors.push(`schemaVersion must be 1, got ${registry.schemaVersion}`);
    }
    if (!registry.entries || typeof registry.entries !== "object" || Array.isArray(registry.entries)) {
      errors.push("entries must be a non-null object map keyed by celId");
      return { ok: false, errors };
    }
    const validRoles = new Set(["hero", "enemy", "npc", "vfx", "prop"]);
    for (const [celId, entry] of Object.entries(registry.entries)) {
      if (!/^[a-z0-9-]+$/.test(celId)) {
        errors.push(`invalid celId "${celId}"`);
      }
      if (!entry || typeof entry !== "object") {
        errors.push(`entry "${celId}" must be an object`);
        continue;
      }
      if (!Array.isArray(entry.targets) || entry.targets.length === 0) {
        errors.push(`entry "${celId}" must define a non-empty targets array`);
      }
      if (entry.gameBinding && typeof entry.gameBinding === "object") {
        const role = entry.gameBinding.role;
        if (role && !validRoles.has(role)) {
          errors.push(`entry "${celId}" gameBinding.role "${role}" invalid`);
        }
      } else {
        errors.push(`entry "${celId}" missing gameBinding object`);
      }
      if (!entry.shortsBinding || typeof entry.shortsBinding !== "object") {
        errors.push(`entry "${celId}" missing shortsBinding object`);
      }
    }
    return { ok: errors.length === 0, errors };
  }

  function resolveGameHeroCelId(registry, spriteKey, fallbackMap) {
    const key = String(spriteKey || "");
    if (key && registry && registry.entries && typeof registry.entries === "object") {
      for (const [celId, entry] of Object.entries(registry.entries)) {
        const gb = entry && entry.gameBinding;
        if (gb && gb.role === "hero" && gb.spriteKey === key) return celId;
      }
    }
    if (fallbackMap && key && Object.prototype.hasOwnProperty.call(fallbackMap, key)) {
      return fallbackMap[key] || null;
    }
    return null;
  }

  function resolveGameEnemyCelId(registry, enemyKind, fallbackMap) {
    const k = Number(enemyKind);
    if (Number.isFinite(k) && registry && registry.entries && typeof registry.entries === "object") {
      for (const [celId, entry] of Object.entries(registry.entries)) {
        const gb = entry && entry.gameBinding;
        if (!gb || gb.role !== "enemy") continue;
        if (gb.enemyKind !== undefined && Number(gb.enemyKind) === k) return celId;
        if (Array.isArray(gb.enemyKinds) && gb.enemyKinds.some((x) => Number(x) === k)) return celId;
      }
    }
    if (fallbackMap && Object.prototype.hasOwnProperty.call(fallbackMap, enemyKind)) {
      return fallbackMap[enemyKind] || null;
    }
    return null;
  }

  function resolveShortsCastBinding(registry, celId) {
    const id = String(celId || "");
    const entry = registry && registry.entries && registry.entries[id];
    const sb = (entry && entry.shortsBinding) || {};
    return {
      displayName: String(sb.displayName || id),
      voiceId: String(sb.voiceId || "default"),
      voiceMode: String(sb.voiceMode || "baseline"),
      speed: Number.isFinite(Number(sb.speed)) && Number(sb.speed) > 0 ? Number(sb.speed) : 0.96,
      defaultEmotion: String(sb.defaultEmotion || "playful"),
      rimColor: String(sb.rimColor || "#f8f4e8"),
      speechAccent: String(sb.speechAccent || "#38bdf8"),
      traits: Array.isArray(sb.traits) ? sb.traits.slice() : (sb.traits ? [String(sb.traits)] : []),
    };
  }

  return {
    CEL_SCHEMA_VERSION,
    STYLE_PACKS,
    CEL_TEMPLATES,
    MOVESET_PRESETS,
    getTemplate,
    getStylePack,
    getMovesetPreset,
    buildSheetPrompts,
    buildClipPrompt,
    validateCelManifest,
    validateCastRegistry,
    resolveGameHeroCelId,
    resolveGameEnemyCelId,
    resolveShortsCastBinding,
  };
});
