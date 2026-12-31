import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";

const params = new URLSearchParams(window.location.search);
const projectId = (params.get("project") || "").trim();
const rawSrc = (params.get("src") || "").trim();
const formatParam = (params.get("format") || "").trim().toLowerCase();
const titleParam = (params.get("title") || "").trim();
const partParam = (params.get("part") || "").trim();
const initialSpin = params.get("spin") === "1";

const viewportEl = document.getElementById("viewport");
const titleEl = document.getElementById("viewerTitle");
const dimsEl = document.getElementById("viewerDims");
const dfmEl = document.getElementById("viewerDfm");
const partSelectEl = document.getElementById("partSelect");
const loadingEl = document.getElementById("loadingOverlay");
const statusEl = document.getElementById("statusText");
const posterEl = document.getElementById("posterFallback");
const errorEl = document.getElementById("errorOverlay");
const errorTextEl = document.getElementById("errorText");
const spinBtn = document.getElementById("spinBtn");
const wireBtn = document.getElementById("wireBtn");
const gridBtn = document.getElementById("gridBtn");
const resetBtn = document.getElementById("resetBtn");

function isSafeSameOriginUrl(urlStr) {
  const s = String(urlStr || "").trim();
  if (!s) return false;
  if (!s.startsWith("/") || s.startsWith("//")) return false;
  if (/^(?:javascript|data|vbscript):/i.test(s)) return false;
  return true;
}

function setStatus(msg) {
  if (statusEl) statusEl.textContent = msg;
  if (loadingEl) loadingEl.hidden = false;
  if (errorEl) errorEl.hidden = true;
}

function hideLoading() {
  if (loadingEl) loadingEl.hidden = true;
}

function showError(msg, posterUrl) {
  hideLoading();
  if (posterUrl && posterEl) {
    posterEl.src = posterUrl;
    posterEl.hidden = false;
  }
  if (errorTextEl) errorTextEl.textContent = msg;
  if (errorEl) errorEl.hidden = false;
}

function setDimsBadge(bbox) {
  if (!dimsEl || !bbox) return;
  const x = Number(bbox.x);
  const y = Number(bbox.y);
  const z = Number(bbox.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
  dimsEl.textContent = `${Math.round(x * 10) / 10} × ${Math.round(y * 10) / 10} × ${Math.round(z * 10) / 10} mm`;
  dimsEl.hidden = false;
}

function setDfmBadge(dfm) {
  if (!dfmEl || !dfm || typeof dfm !== "object") return;
  const ok = dfm.ok !== false && dfm.pass !== false && (!Array.isArray(dfm.errors) || dfm.errors.length === 0);
  dfmEl.textContent = ok ? "DFM OK" : "DFM Check";
  dfmEl.classList.toggle("warn", !ok);
  dfmEl.hidden = false;
}

let renderer = null;
let scene = null;
let camera = null;
let controls = null;
let grid = null;
let currentModel = null;
let rafId = null;
let isDisposed = false;
let wireframe = false;
let showGrid = true;
let autoSpin = initialSpin;
let currentProject = null;
let modelRadius = 50;
let modelCenter = new THREE.Vector3(0, 0, 20);
let resizeObserver = null;

function disposeObject(obj) {
  if (!obj) return;
  obj.traverse((child) => {
    if (child.geometry && typeof child.geometry.dispose === "function") {
      child.geometry.dispose();
    }
    if (child.material) {
      const mats = Array.isArray(child.material) ? child.material : [child.material];
      for (const m of mats) {
        if (m && typeof m.dispose === "function") m.dispose();
      }
    }
  });
}

function initScene() {
  const width = Math.max(1, viewportEl.clientWidth || window.innerWidth);
  const height = Math.max(1, viewportEl.clientHeight || window.innerHeight);

  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x070d1a);

  camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 20000);
  camera.up.set(0, 0, 1);
  camera.position.set(120, -120, 90);

  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  viewportEl.appendChild(renderer.domElement);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.autoRotate = autoSpin;
  controls.autoRotateSpeed = 1.6;
  controls.target.set(0, 0, 20);

  const hemi = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 0.95);
  hemi.position.set(0, 0, 1);
  scene.add(hemi);

  const keyLight = new THREE.DirectionalLight(0xffffff, 1.35);
  keyLight.position.set(160, -180, 260);
  scene.add(keyLight);

  const fillLight = new THREE.DirectionalLight(0x93c5fd, 0.55);
  fillLight.position.set(-180, 120, 120);
  scene.add(fillLight);

  const rimLight = new THREE.DirectionalLight(0x38bdf8, 0.45);
  rimLight.position.set(-40, -180, 80);
  scene.add(rimLight);

  grid = new THREE.GridHelper(220, 22, 0x334155, 0x1e293b);
  grid.rotation.x = Math.PI / 2;
  grid.visible = showGrid;
  scene.add(grid);

  resizeObserver = new ResizeObserver(() => {
    if (isDisposed || !renderer || !camera) return;
    const w = Math.max(1, viewportEl.clientWidth);
    const h = Math.max(1, viewportEl.clientHeight);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  });
  resizeObserver.observe(viewportEl);

  const animate = () => {
    if (isDisposed) return;
    rafId = requestAnimationFrame(animate);
    controls.update();
    renderer.render(scene, camera);
  };
  animate();
}

function updateGridForRadius(radius) {
  if (!grid || !scene) return;
  scene.remove(grid);
  disposeObject(grid);
  const size = Math.max(40, Math.ceil((radius * 3.8) / 20) * 20);
  const divisions = Math.max(10, Math.min(40, Math.round(size / Math.max(5, Math.pow(10, Math.floor(Math.log10(size / 12)))))));
  grid = new THREE.GridHelper(size, divisions, 0x334155, 0x1e293b);
  grid.rotation.x = Math.PI / 2;
  grid.visible = showGrid;
  scene.add(grid);
}

function setCameraPreset(preset) {
  if (!camera || !controls) return;
  const dist = Math.max(12, modelRadius * 2.45);
  const t = modelCenter;
  if (preset === "top") {
    camera.position.set(t.x, t.y - 0.001, t.z + dist * 1.15);
  } else if (preset === "front") {
    camera.position.set(t.x, t.y - dist * 1.1, t.z);
  } else if (preset === "side") {
    camera.position.set(t.x + dist * 1.1, t.y, t.z);
  } else {
    camera.position.set(t.x + dist * 0.78, t.y - dist * 0.85, t.z + dist * 0.62);
  }
  camera.near = Math.max(0.05, modelRadius / 250);
  camera.far = Math.max(5000, modelRadius * 50);
  camera.updateProjectionMatrix();
  controls.target.copy(t);
  controls.update();
}

function applyWireframe(obj, enabled) {
  if (!obj) return;
  obj.traverse((child) => {
    if (!child.isMesh || !child.material) return;
    const mats = Array.isArray(child.material) ? child.material : [child.material];
    for (const m of mats) {
      if (m && "wireframe" in m) {
        m.wireframe = Boolean(enabled);
        m.needsUpdate = true;
      }
    }
  });
}

function mountModelRoot(root, { isYupGltf = false, mBbox = null } = {}) {
  if (currentModel && scene) {
    scene.remove(currentModel);
    disposeObject(currentModel);
    currentModel = null;
  }
  root.updateMatrixWorld(true);
  const boxCheck = new THREE.Box3().setFromObject(root);
  const sz = new THREE.Vector3();
  boxCheck.getSize(sz);

  if (isYupGltf) {
    const maxGltfDim = Math.max(sz.x, sz.y, sz.z);
    const maxBboxDim = mBbox ? Math.max(Number(mBbox.x) || 0, Number(mBbox.y) || 0, Number(mBbox.z) || 0) : 0;
    if (maxBboxDim > 10 && maxGltfDim > 0 && maxGltfDim < 3.0) {
      root.scale.multiplyScalar(1000);
      root.updateMatrixWorld(true);
      new THREE.Box3().setFromObject(root).getSize(sz);
    }
    const childRotX = root.children[0] ? Math.abs(root.children[0].rotation.x) : 0;
    const looksYup =
      childRotX > 1.2 ||
      (mBbox &&
        Math.abs(sz.z - Number(mBbox.y || 0)) < 5.0 &&
        Math.abs(sz.x - Number(mBbox.x || 0)) < 5.0 &&
        Math.abs(sz.z - sz.y) > 5.0) ||
      (!mBbox && maxGltfDim > 0);
    if (looksYup) {
      root.rotation.x = Math.PI / 2;
    }
  }

  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  if (box.isEmpty()) {
    throw new Error("Model contains no renderable geometry");
  }
  const center = new THREE.Vector3();
  box.getCenter(center);
  root.position.x -= center.x;
  root.position.y -= center.y;
  root.position.z -= box.min.z;

  applyWireframe(root, wireframe);
  scene.add(root);
  currentModel = root;

  root.updateMatrixWorld(true);
  const finalBox = new THREE.Box3().setFromObject(root);
  const finalSize = new THREE.Vector3();
  finalBox.getSize(finalSize);
  const sphere = new THREE.Sphere();
  finalBox.getBoundingSphere(sphere);
  modelRadius = Math.max(1, sphere.radius || 50);
  modelCenter = new THREE.Vector3(0, 0, Math.max(0.5, finalSize.z / 2));
  updateGridForRadius(modelRadius);
  setCameraPreset("iso");
  if (!mBbox) {
    setDimsBadge({ x: finalSize.x, y: finalSize.y, z: finalSize.z });
  }
  if (posterEl) posterEl.hidden = true;
  hideLoading();
}

const gltfLoader = new GLTFLoader();
const stlLoader = new STLLoader();

function loadGlb(url, opts = {}) {
  return new Promise((resolve, reject) => {
    gltfLoader.load(
      url,
      (gltf) => {
        try {
          mountModelRoot(gltf.scene, { isYupGltf: true, mBbox: opts.mBbox || null });
          resolve(gltf);
        } catch (e) {
          reject(e);
        }
      },
      undefined,
      reject
    );
  });
}

function loadStl(url, color = 0x38bdf8) {
  return new Promise((resolve, reject) => {
    stlLoader.load(
      url,
      (geom) => {
        try {
          geom.computeVertexNormals();
          const mat = new THREE.MeshStandardMaterial({
            color,
            roughness: 0.42,
            metalness: 0.16,
          });
          const mesh = new THREE.Mesh(geom, mat);
          mountModelRoot(mesh, { isYupGltf: false });
          resolve(mesh);
        } catch (e) {
          reject(e);
        }
      },
      undefined,
      reject
    );
  });
}

function notifyReady(meta) {
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "agy-3d-ready", ...meta }, window.location.origin);
    }
  } catch {}
}

async function loadCadProjectPart(project, selectedStl) {
  const pid = encodeURIComponent(project.id);
  const ver = encodeURIComponent((project.metrics && project.metrics.builtAt) || project.updatedAt || String(Date.now()));
  const posterUrl = `/cad-studio/api/projects/${pid}/files/preview.png?v=${ver}`;
  setStatus(selectedStl ? `Loading ${selectedStl}...` : "Loading 3D model...");
  try {
    if (selectedStl) {
      await loadStl(`/cad-studio/api/projects/${pid}/files/${encodeURIComponent(selectedStl)}?v=${ver}`);
    } else {
      try {
        await loadGlb(`/cad-studio/api/projects/${pid}/files/model.glb?v=${ver}`, {
          mBbox: (project.metrics && project.metrics.bbox) || null,
        });
      } catch {
        await loadStl(`/cad-studio/api/projects/${pid}/files/model.stl?v=${ver}`);
      }
    }
    notifyReady({
      title: project.title || project.id,
      bbox: (project.metrics && project.metrics.bbox) || null,
      partsCount: Array.isArray(project.exportedParts) ? project.exportedParts.length : 0,
    });
  } catch (err) {
    showError(err && err.message ? err.message : "Failed to load 3D model", posterUrl);
  }
}

async function loadFromParams() {
  if (projectId) {
    const pid = encodeURIComponent(projectId);
    const posterUrl = `/cad-studio/api/projects/${pid}/files/preview.png`;
    if (titleEl) titleEl.textContent = titleParam || projectId;
    setStatus("Loading CAD Studio project...");
    try {
      const res = await fetch(`/cad-studio/api/projects/${pid}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`CAD Studio returned HTTP ${res.status}`);
      const data = await res.json();
      const project = data.project || data;
      currentProject = project;
      if (titleEl) titleEl.textContent = titleParam || project.title || project.id;
      if (project.metrics && project.metrics.bbox) setDimsBadge(project.metrics.bbox);
      if (project.metrics && project.metrics.dfm) setDfmBadge(project.metrics.dfm);
      if (!project.hasBuild) {
        showError("Project has no build yet. Build it in CAD Studio to view 3D geometry.");
        return;
      }
      const parts = Array.isArray(project.exportedParts) ? project.exportedParts.filter((ep) => ep && ep.stl) : [];
      if (parts.length > 0 && partSelectEl) {
        partSelectEl.textContent = "";
        const fullOpt = document.createElement("option");
        fullOpt.value = "";
        fullOpt.textContent = "Full Assembly";
        partSelectEl.appendChild(fullOpt);
        for (const ep of parts) {
          const opt = document.createElement("option");
          opt.value = ep.stl;
          opt.textContent = ep.name || ep.stl;
          partSelectEl.appendChild(opt);
        }
        if (partParam && parts.some((ep) => ep.stl === partParam || ep.name === partParam)) {
          const hit = parts.find((ep) => ep.stl === partParam || ep.name === partParam);
          partSelectEl.value = hit.stl;
        }
        partSelectEl.hidden = false;
      }
      await loadCadProjectPart(project, partSelectEl && !partSelectEl.hidden ? partSelectEl.value : "");
    } catch (err) {
      showError(err && err.message ? err.message : "Failed to load CAD Studio project", posterUrl);
    }
    return;
  }

  if (rawSrc) {
    if (!isSafeSameOriginUrl(rawSrc)) {
      showError("Invalid or unsafe 3D model URL.");
      return;
    }
    const cleanTitle = titleParam || rawSrc.split("/").pop().split("?")[0] || "3D Model";
    if (titleEl) titleEl.textContent = cleanTitle;
    const isStl = formatParam === "stl" || /\.stl(?:$|\?)/i.test(rawSrc);
    setStatus("Loading 3D asset...");
    try {
      if (isStl) {
        await loadStl(rawSrc);
      } else {
        await loadGlb(rawSrc);
      }
      notifyReady({ title: cleanTitle, bbox: null, partsCount: 0 });
    } catch (err) {
      showError(err && err.message ? err.message : "Failed to load 3D asset");
    }
    return;
  }

  showError("Specify ?project=<id> or ?src=/... to view a 3D model.");
}

function bindControls() {
  for (const btn of document.querySelectorAll("[data-preset]")) {
    btn.addEventListener("click", () => {
      setCameraPreset(btn.getAttribute("data-preset"));
    });
  }
  if (spinBtn) {
    spinBtn.setAttribute("aria-pressed", autoSpin ? "true" : "false");
    spinBtn.classList.toggle("active", autoSpin);
    spinBtn.addEventListener("click", () => {
      autoSpin = !autoSpin;
      if (controls) controls.autoRotate = autoSpin;
      spinBtn.setAttribute("aria-pressed", autoSpin ? "true" : "false");
      spinBtn.classList.toggle("active", autoSpin);
    });
  }
  if (wireBtn) {
    wireBtn.addEventListener("click", () => {
      wireframe = !wireframe;
      applyWireframe(currentModel, wireframe);
      wireBtn.setAttribute("aria-pressed", wireframe ? "true" : "false");
      wireBtn.classList.toggle("active", wireframe);
    });
  }
  if (gridBtn) {
    gridBtn.addEventListener("click", () => {
      showGrid = !showGrid;
      if (grid) grid.visible = showGrid;
      gridBtn.setAttribute("aria-pressed", showGrid ? "true" : "false");
      gridBtn.classList.toggle("active", showGrid);
    });
  }
  if (resetBtn) {
    resetBtn.addEventListener("click", () => setCameraPreset("iso"));
  }
  if (partSelectEl) {
    partSelectEl.addEventListener("change", () => {
      if (currentProject) loadCadProjectPart(currentProject, partSelectEl.value);
    });
  }
  window.addEventListener("message", (ev) => {
    if (ev.origin !== window.location.origin) return;
    const data = ev.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "agy-3d-preset" && typeof data.preset === "string") {
      setCameraPreset(data.preset);
    }
  });
}

function cleanup() {
  isDisposed = true;
  if (rafId != null) cancelAnimationFrame(rafId);
  if (resizeObserver) resizeObserver.disconnect();
  if (currentModel) {
    disposeObject(currentModel);
    currentModel = null;
  }
  if (grid) disposeObject(grid);
  if (controls && typeof controls.dispose === "function") controls.dispose();
  if (renderer && typeof renderer.dispose === "function") {
    renderer.dispose();
    if (typeof renderer.forceContextLoss === "function") {
      try {
        renderer.forceContextLoss();
      } catch {}
    }
  }
}

window.addEventListener("pagehide", cleanup);
window.addEventListener("beforeunload", cleanup);

try {
  initScene();
  bindControls();
  loadFromParams();
} catch (err) {
  const posterUrl = projectId ? `/cad-studio/api/projects/${encodeURIComponent(projectId)}/files/preview.png` : "";
  showError(`WebGL unavailable: ${err && err.message ? err.message : "unknown error"}`, posterUrl);
}
