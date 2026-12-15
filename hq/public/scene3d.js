// AI Company HQ — real 3D headquarters (Three.js).
// The office is driven only by real application events returned by /api/hq/live:
//   - brain_connected  -> green neural glow + neural animation (only after a verified provider connection)
//   - employee.meeting -> the employee walks to the real meeting room and takes a seat
//   - otherwise the employee stands at their desk.
import * as THREE from './vendor/three.module.min.js';
import { OrbitControls } from './vendor/OrbitControls.js';

export const DEPT_CENTERS = {
  Development: [-32, -28],
  Design: [0, -28],
  'Video and Presentations': [32, -28],
  Research: [-32, 0],
  Marketing: [32, 0],
  'Sales and Support': [-32, 28],
  'Quality Assurance': [0, 28],
  'Operations and Automation': [32, 28],
};

const DEPT_COLORS = {
  Management: 0x263243,
  Development: 0x3353d1,
  Design: 0x8450cf,
  'Video and Presentations': 0xd9772a,
  Research: 0x1c8f76,
  Marketing: 0xc64a7c,
  'Sales and Support': 0x1e8aa8,
  'Quality Assurance': 0x5c8a30,
  'Operations and Automation': 0x5c6b80,
};

export const ROOMS = {
  meeting_a: { label: 'Meeting Room A', center: [-64, -28], kind: 'meeting' },
  meeting_b: { label: 'Meeting Room B', center: [64, -28], kind: 'meeting' },
  meeting_c: { label: 'Meeting Room C', center: [64, 28], kind: 'meeting' },
  manager_office: { label: "Manager's Office", center: [-64, 0], kind: 'office' },
  founder_office: { label: "Founder's Office", center: [64, 0], kind: 'office' },
  lounge: { label: 'Lounge', center: [-64, 28], kind: 'lounge' },
};

const BRAIN_POS = new THREE.Vector3(0, 5.6, 0);
const BRAIN_SCALE = 1.55;
const SKIN = [0xf1c8a9, 0xe4b28f, 0xc48d64, 0x9d6c46, 0x73513a, 0xf6d6bf, 0x8a5a3b];
const HAIR = [0x24201d, 0x3c2b1e, 0x5c442c, 0x151515, 0x8c6c46, 0x2e2620, 0xb9a283];

const VIEWS = {
  overview: { pos: [0, 80, 100], tgt: [0, 0, 2] },
  brain: { pos: [0, 7.4, 16.5], tgt: [0, 5.6, 0] },
  manager: { pos: [-55, 7.2, 12.5], tgt: [-64, 1.4, 0.5] },
  founder: { pos: [55, 7.2, 12.5], tgt: [64, 1.4, 0.5] },
  meetings: { pos: [0, 32, -66], tgt: [0, 1, -27] },
};

function makeLabel(text, { color = '#1d232c', bg = 'rgba(255,255,255,0.92)', height = 1.5 } = {}) {
  const font = '650 46px -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
  const probe = document.createElement('canvas').getContext('2d');
  probe.font = font;
  const tw = Math.ceil(probe.measureText(text).width);
  const w = tw + 56;
  const h = 104;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  ctx.font = font;
  const r = 26;
  ctx.beginPath();
  ctx.moveTo(r, 4); ctx.lineTo(w - r, 4); ctx.quadraticCurveTo(w - 4, 4, w - 4, r + 4);
  ctx.lineTo(w - 4, h - r - 4); ctx.quadraticCurveTo(w - 4, h - 4, w - r, h - 4);
  ctx.lineTo(r, h - 4); ctx.quadraticCurveTo(4, h - 4, 4, h - r - 4);
  ctx.lineTo(4, r + 4); ctx.quadraticCurveTo(4, 4, r, 4);
  ctx.closePath();
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.strokeStyle = 'rgba(16,19,24,0.12)';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, w / 2, h / 2 + 2);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false });
  const sp = new THREE.Sprite(mat);
  sp.scale.set((w / h) * height, height, 1);
  return sp;
}

function deptGrid(n) {
  const cols = Math.max(1, Math.min(5, Math.ceil(Math.sqrt(n * 1.5))));
  const rows = Math.ceil(n / cols);
  return { cols, rows };
}

function buildSeats() {
  const seats = {};
  for (const [key, room] of Object.entries(ROOMS)) {
    const [cx, cz] = room.center;
    const list = [];
    if (room.kind === 'meeting') {
      for (const zs of [-1, 1]) {
        for (const dx of [-2.4, -1.2, 0, 1.2, 2.4]) {
          list.push({ x: cx + dx, z: cz + zs * 2.35, yaw: zs < 0 ? 0 : Math.PI });
        }
      }
      for (let i = 0; i < 14; i++) {
        const a = Math.PI * (0.15 + (i / 13) * 0.7);
        const px = cx + Math.cos(a) * 5.6;
        const pz = cz + Math.sin(a) * 4.6 + 0.4;
        list.push({ x: px, z: pz, yaw: Math.atan2(cx - px, cz - pz) + Math.PI });
      }
    } else if (room.kind === 'office') {
      list.push({ x: cx - 2.9, z: cz + 2.2, yaw: Math.PI }, { x: cx + 2.9, z: cz + 2.2, yaw: Math.PI }, { x: cx, z: cz + 3.6, yaw: Math.PI });
    } else {
      for (let i = 0; i < 12; i++) {
        const a = (i / 12) * Math.PI * 2;
        const px = cx + Math.cos(a) * 4.2;
        const pz = cz + Math.sin(a) * 3.6;
        list.push({ x: px, z: pz, yaw: Math.atan2(cx - px, cz - pz) });
      }
    }
    seats[key] = list;
  }
  return seats;
}

export function createHQScene(container, { onSelect } = {}) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  } catch (err) {
    return null;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0xf1f3f7, 1);
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xf1f3f7);
  scene.fog = new THREE.Fog(0xf1f3f7, 190, 420);

  const camera = new THREE.PerspectiveCamera(42, 1, 0.5, 900);
  camera.position.set(...VIEWS.overview.pos);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(...VIEWS.overview.tgt);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 6;
  controls.maxDistance = 190;
  controls.maxPolarAngle = Math.PI * 0.49;
  controls.screenSpacePanning = false;

  // ---------- lights ----------
  scene.add(new THREE.HemisphereLight(0xffffff, 0xc7ccd8, 1.25));
  const sun = new THREE.DirectionalLight(0xffffff, 1.5);
  sun.position.set(50, 90, 40);
  scene.add(sun);
  const fill = new THREE.DirectionalLight(0xffffff, 0.45);
  fill.position.set(-60, 50, -40);
  scene.add(fill);

  // ---------- shared geometries / materials ----------
  const MAT = {
    floor: new THREE.MeshStandardMaterial({ color: 0xf7f8fa, roughness: 0.95 }),
    pad: new THREE.MeshStandardMaterial({ color: 0xeef1f5, roughness: 0.9 }),
    white: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.7 }),
    dark: new THREE.MeshStandardMaterial({ color: 0x2a3038, roughness: 0.7 }),
    metal: new THREE.MeshStandardMaterial({ color: 0x8d96a5, roughness: 0.4, metalness: 0.5 }),
    wood: new THREE.MeshStandardMaterial({ color: 0xcfc3b2, roughness: 0.75 }),
    woodDark: new THREE.MeshStandardMaterial({ color: 0x8f8272, roughness: 0.8 }),
    screen: new THREE.MeshStandardMaterial({ color: 0x1c2536, roughness: 0.3, metalness: 0.2, emissive: 0x16294d, emissiveIntensity: 0.6 }),
    glass: new THREE.MeshStandardMaterial({ color: 0xa9bcd6, transparent: true, opacity: 0.12, roughness: 0.15, metalness: 0.1, depthWrite: false }),
    glassEdge: new THREE.LineBasicMaterial({ color: 0x8ea3c0, transparent: true, opacity: 0.55 }),
    plant: new THREE.MeshStandardMaterial({ color: 0x3d7a52, roughness: 0.85 }),
    pot: new THREE.MeshStandardMaterial({ color: 0xd8d3ca, roughness: 0.85 }),
    rug: new THREE.MeshStandardMaterial({ color: 0xdfe4ec, roughness: 1 }),
    sofa: new THREE.MeshStandardMaterial({ color: 0x9aa7bd, roughness: 0.95 }),
    chair: new THREE.MeshStandardMaterial({ color: 0x39414f, roughness: 0.8 }),
    desktop: new THREE.MeshStandardMaterial({ color: 0xe8e2d8, roughness: 0.7 }),
    shadow: new THREE.MeshBasicMaterial({ color: 0x101318, transparent: true, opacity: 0.09, depthWrite: false }),
  };
  const GEO = {
    box: new THREE.BoxGeometry(1, 1, 1),
    shadow: new THREE.CircleGeometry(0.55, 20),
  };

  function box(mat, sx, sy, sz, x, y, z) {
    const m = new THREE.Mesh(GEO.box, mat);
    m.scale.set(sx, sy, sz);
    m.position.set(x, y, z);
    return m;
  }

  // ---------- floor ----------
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(172, 96), MAT.floor);
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = 0;
  scene.add(floor);

  const grid = new THREE.GridHelper(172, 86, 0xe1e5ec, 0xedf0f4);
  grid.position.y = 0.012;
  grid.material.transparent = true;
  grid.material.opacity = 0.75;
  scene.add(grid);

  // ---------- atrium ----------
  const atrium = new THREE.Mesh(new THREE.CircleGeometry(11.5, 72), new THREE.MeshStandardMaterial({ color: 0xeaf0fb, roughness: 0.9 }));
  atrium.rotation.x = -Math.PI / 2;
  atrium.position.y = 0.03;
  scene.add(atrium);
  const atriumRing = new THREE.Mesh(new THREE.RingGeometry(11.5, 11.9, 72), new THREE.MeshBasicMaterial({ color: 0x3353d1, transparent: true, opacity: 0.25, side: THREE.DoubleSide }));
  atriumRing.rotation.x = -Math.PI / 2;
  atriumRing.position.y = 0.045;
  scene.add(atriumRing);

  // ---------- department blocks ----------
  const deptGroups = {};
  for (const [dept, [cx, cz]] of Object.entries(DEPT_CENTERS)) {
    const g = new THREE.Group();
    const tint = new THREE.Color(DEPT_COLORS[dept]).lerp(new THREE.Color(0xffffff), 0.86);
    const pad = new THREE.Mesh(new THREE.BoxGeometry(26, 0.1, 21), new THREE.MeshStandardMaterial({ color: tint, roughness: 0.92 }));
    pad.position.set(cx, 0.05, cz);
    g.add(pad);
    const edge = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(26, 0.1, 21)), new THREE.LineBasicMaterial({ color: DEPT_COLORS[dept], transparent: true, opacity: 0.35 }));
    edge.position.set(cx, 0.105, cz);
    g.add(edge);
    const lbl = makeLabel(dept, { height: 1.7, color: '#1d232c' });
    lbl.position.set(cx, 5.1, cz - 8.2);
    g.add(lbl);
    scene.add(g);
    deptGroups[dept] = g;
  }

  // ---------- rooms ----------
  function glassWall(cx, cz, len, alongX, offset, height = 2.7) {
    const g = new THREE.Group();
    const sx = alongX ? len : 0.12;
    const sz = alongX ? 0.12 : len;
    const boxG = new THREE.BoxGeometry(sx, height, sz);
    const m = new THREE.Mesh(boxG, MAT.glass);
    m.position.set(cx, height / 2 + 0.1, cz);
    g.add(m);
    const ed = new THREE.LineSegments(new THREE.EdgesGeometry(boxG), MAT.glassEdge);
    ed.position.copy(m.position);
    g.add(ed);
    return g;
  }

  for (const [key, room] of Object.entries(ROOMS)) {
    const [cx, cz] = room.center;
    const g = new THREE.Group();
    const pad = new THREE.Mesh(new THREE.BoxGeometry(26, 0.11, 21), new THREE.MeshStandardMaterial({
      color: room.kind === 'meeting' ? 0xe9eef7 : room.kind === 'office' ? 0xf0ece4 : 0xeef0f2, roughness: 0.92,
    }));
    pad.position.set(cx, 0.055, cz);
    g.add(pad);
    const hw = 12.9, hd = 10.4, h = 2.7;
    // back + sides glass, front split with a door gap
    g.add(glassWall(cx, cz - hd, hw * 2, true, 0, h));
    g.add(glassWall(cx - hw, cz, hd * 2, false, 0, h));
    g.add(glassWall(cx + hw, cz, hd * 2, false, 0, h));
    g.add(glassWall(cx - 8.6, cz + hd, 7.2, true, 0, h));
    g.add(glassWall(cx + 8.6, cz + hd, 7.2, true, 0, h));
    const lbl = makeLabel(room.label, { height: 1.5, color: '#33415c' });
    lbl.position.set(cx, 4.5, cz - 8.4);
    g.add(lbl);

    if (room.kind === 'meeting') {
      g.add(box(MAT.wood, 6.9, 0.12, 3.1, cx, 0.74, cz));
      for (const dx of [-3, 0, 3]) g.add(box(MAT.dark, 0.18, 0.72, 1.1, cx + dx, 0.36, cz));
      for (const zs of [-1, 1]) {
        for (const dx of [-2.4, -1.2, 0, 1.2, 2.4]) {
          g.add(box(MAT.chair, 0.56, 0.08, 0.56, cx + dx, 0.47, cz + zs * 2.0));
          g.add(box(MAT.chair, 0.56, 0.52, 0.07, cx + dx, 0.82, cz + zs * 2.28));
          g.add(box(MAT.metal, 0.07, 0.42, 0.07, cx + dx, 0.24, cz + zs * 2.0));
        }
      }
      g.add(box(MAT.white, 0.08, 1.5, 4.4, cx, 1.9, cz - 10.15));
      g.add(box(MAT.dark, 0.12, 0.1, 4.6, cx, 2.68, cz - 10.15));
    } else if (room.kind === 'office') {
      const isFounder = key === 'founder_office';
      g.add(box(MAT.woodDark, 2.7, 0.13, 1.1, cx, 0.75, cz - 4.4));
      for (const dx of [-1.15, 1.15]) g.add(box(MAT.dark, 0.14, 0.74, 0.9, cx + dx, 0.37, cz - 4.4));
      g.add(box(MAT.screen, 0.85, 0.5, 0.06, cx, 1.12, cz - 4.62));
      g.add(box(MAT.dark, 0.1, 0.26, 0.1, cx, 0.88, cz - 4.62));
      g.add(box(isFounder ? MAT.sofa : MAT.chair, 1.1, 0.12, 1.0, cx, 0.52, cz - 5.2));
      g.add(box(isFounder ? MAT.sofa : MAT.chair, 1.1, 0.85, 0.14, cx, 0.92, cz - 5.78));
      g.add(box(MAT.metal, 0.1, 0.48, 0.1, cx, 0.24, cz - 5.2));
      // guest chairs
      for (const dx of [-2.9, 2.9]) {
        g.add(box(MAT.chair, 0.56, 0.08, 0.56, cx + dx, 0.47, cz - 2.6));
        g.add(box(MAT.chair, 0.56, 0.5, 0.07, cx + dx, 0.8, cz - 2.32));
      }
      // shelf
      g.add(box(MAT.woodDark, 0.5, 2.2, 3.6, cx + 11.6, 1.1, cz + 5.5));
      // rug + plants
      const rug = new THREE.Mesh(new THREE.CircleGeometry(3.4, 36), MAT.rug);
      rug.rotation.x = -Math.PI / 2;
      rug.position.set(cx - 0.3, 0.115, cz + 0.6);
      g.add(rug);
      for (const dx of [-10.2, 10.2]) {
        g.add(box(MAT.pot, 0.55, 0.5, 0.55, cx + dx, 0.35, cz + 8.4));
        const fol = new THREE.Mesh(new THREE.SphereGeometry(0.62, 14, 12), MAT.plant);
        fol.position.set(cx + dx, 1.15, cz + 8.4);
        g.add(fol);
      }
    } else {
      // lounge
      const rug = new THREE.Mesh(new THREE.CircleGeometry(4.4, 36), MAT.rug);
      rug.rotation.x = -Math.PI / 2;
      rug.position.set(cx, 0.115, cz);
      g.add(rug);
      g.add(box(MAT.sofa, 4.6, 0.5, 1.2, cx, 0.36, cz - 3.4));
      g.add(box(MAT.sofa, 4.6, 0.55, 0.25, cx, 0.8, cz - 3.95));
      g.add(box(MAT.sofa, 1.2, 0.5, 4.2, cx - 4.2, 0.36, cz + 0.4));
      g.add(box(MAT.sofa, 0.25, 0.55, 4.2, cx - 4.75, 0.8, cz + 0.4));
      g.add(box(MAT.wood, 2.4, 0.1, 1.3, cx, 0.46, cz + 0.2));
      g.add(box(MAT.dark, 0.12, 0.4, 0.12, cx, 0.22, cz + 0.2));
      for (const dx of [-9.5, 9.5]) {
        g.add(box(MAT.pot, 0.6, 0.55, 0.6, cx + dx, 0.38, cz + 7.8));
        const fol = new THREE.Mesh(new THREE.SphereGeometry(0.68, 14, 12), MAT.plant);
        fol.position.set(cx + dx, 1.25, cz + 7.8);
        g.add(fol);
      }
    }
    scene.add(g);
  }

  // ---------- desks (static desks placed once employees arrive) ----------
  const deskLayer = new THREE.Group();
  scene.add(deskLayer);

  function addDesk(x, z, deptColor, rotY = 0, scale = 1) {
    const g = new THREE.Group();
    const accent = new THREE.MeshStandardMaterial({ color: new THREE.Color(deptColor).lerp(new THREE.Color(0xffffff), 0.55), roughness: 0.8 });
    g.add(box(MAT.desktop, 1.55, 0.065, 0.82, 0, 0.745, 0));
    for (const dx of [-0.68, 0.68]) for (const dz of [-0.3, 0.3]) g.add(box(MAT.metal, 0.06, 0.72, 0.06, dx, 0.36, dz));
    g.add(box(accent, 1.45, 0.4, 0.04, 0, 0.5, -0.38));
    g.add(box(MAT.screen, 0.62, 0.4, 0.045, 0, 1.06, -0.2));
    g.add(box(MAT.dark, 0.1, 0.26, 0.1, 0, 0.87, -0.2));
    g.add(box(MAT.white, 0.46, 0.02, 0.16, 0, 0.79, 0.16));
    const sh = new THREE.Mesh(GEO.shadow, MAT.shadow);
    sh.rotation.x = -Math.PI / 2;
    sh.scale.set(1.7, 1.1, 1);
    sh.position.set(0, 0.015, 0.3);
    g.add(sh);
    g.scale.setScalar(scale);
    g.position.set(x, 0.1, z);
    g.rotation.y = rotY;
    deskLayer.add(g);
  }

  function addChair(x, z, yaw) {
    const g = new THREE.Group();
    g.add(box(MAT.chair, 0.52, 0.07, 0.52, 0, 0.47, 0));
    g.add(box(MAT.chair, 0.52, 0.5, 0.06, 0, 0.78, 0.25));
    g.add(box(MAT.metal, 0.07, 0.44, 0.07, 0, 0.23, 0));
    g.position.set(x, 0.08, z);
    g.rotation.y = yaw;
    deskLayer.add(g);
  }

  // ---------- the brain ----------
  const brainHolder = new THREE.Group();
  brainHolder.position.copy(BRAIN_POS);
  brainHolder.scale.setScalar(BRAIN_SCALE);
  scene.add(brainHolder);

  function foldedSphere(radius) {
    const g = new THREE.SphereGeometry(radius, 56, 40);
    const pos = g.attributes.position;
    const v = new THREE.Vector3();
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).normalize();
      const fold = Math.sin(v.x * 9.5 + v.y * 5.5) * 0.055 + Math.sin(v.y * 8.2 + v.z * 6.8 + 1.3) * 0.04 + Math.sin(v.z * 7.5 - v.x * 4.5) * 0.03;
      v.multiplyScalar(radius * (1 + fold));
      pos.setXYZ(i, v.x, v.y, v.z);
    }
    g.computeVertexNormals();
    return g;
  }

  const brainMat = new THREE.MeshStandardMaterial({
    color: 0xd4a09b, roughness: 0.58, metalness: 0.03,
    emissive: 0x16a34a, emissiveIntensity: 0,
  });
  const hemiGeo = foldedSphere(1.6);
  const hemiL = new THREE.Mesh(hemiGeo, brainMat);
  hemiL.scale.set(0.84, 0.8, 1.06);
  hemiL.position.set(-1.0, 0, 0);
  hemiL.rotation.z = 0.05;
  brainHolder.add(hemiL);
  const hemiR = new THREE.Mesh(hemiGeo, brainMat);
  hemiR.scale.set(0.84, 0.8, 1.06);
  hemiR.position.set(1.0, 0, 0);
  hemiR.rotation.z = -0.05;
  brainHolder.add(hemiR);

  const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.42, 1.5, 18), brainMat);
  stem.position.set(0, -1.5, 0.2);
  stem.rotation.x = 0.28;
  brainHolder.add(stem);
  const stemBase = new THREE.Mesh(new THREE.SphereGeometry(0.42, 16, 12), brainMat);
  stemBase.position.set(0, -2.2, 0.38);
  brainHolder.add(stemBase);

  const cereGeo = foldedSphere(0.62);
  for (const dx of [-0.55, 0.55]) {
    const c = new THREE.Mesh(cereGeo, brainMat);
    c.scale.set(1, 0.85, 1);
    c.position.set(dx, -1.38, -1.15);
    brainHolder.add(c);
  }

  // glow shell (only visible when a model connection is verified)
  const glowShell = new THREE.Mesh(
    new THREE.SphereGeometry(2.75, 36, 24),
    new THREE.MeshBasicMaterial({ color: 0x3ee884, transparent: true, opacity: 0.07, depthWrite: false, blending: THREE.AdditiveBlending })
  );
  glowShell.scale.set(1.08, 0.88, 1.12);
  glowShell.visible = false;
  brainHolder.add(glowShell);

  const brainLight = new THREE.PointLight(0x3fe884, 0, 30, 1.6);
  brainLight.position.copy(BRAIN_POS);
  brainLight.visible = false;
  scene.add(brainLight);

  // neural animation (visible only while connected)
  const neural = new THREE.Group();
  neural.visible = false;
  brainHolder.add(neural);
  const rnd = (s) => { const x = Math.sin(s * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
  const curves = [];
  const lineMat = new THREE.LineBasicMaterial({ color: 0x2fe07a, transparent: true, opacity: 0.34, depthTest: false });
  for (let i = 0; i < 20; i++) {
    const pts = [];
    for (let k = 0; k < 5; k++) {
      const s = i * 17 + k * 3;
      pts.push(new THREE.Vector3((rnd(s) * 2 - 1) * 1.9, (rnd(s + 1) * 2 - 1) * 1.25, (rnd(s + 2) * 2 - 1) * 1.7));
    }
    const curve = new THREE.CatmullRomCurve3(pts);
    curves.push(curve);
    const lg = new THREE.BufferGeometry().setFromPoints(curve.getPoints(30));
    const line = new THREE.Line(lg, lineMat);
    line.renderOrder = 4;
    neural.add(line);
  }
  const SPARKS = 64;
  const sparkGeo = new THREE.BufferGeometry();
  const sparkPos = new Float32Array(SPARKS * 3);
  sparkGeo.setAttribute('position', new THREE.BufferAttribute(sparkPos, 3));
  const sparkMat = new THREE.PointsMaterial({
    color: 0x86ffb8, size: 0.16, transparent: true, opacity: 0.95, depthWrite: false, depthTest: false,
    blending: THREE.AdditiveBlending, sizeAttenuation: true,
  });
  const sparks = new THREE.Points(sparkGeo, sparkMat);
  sparks.renderOrder = 6;
  sparks.frustumCulled = false;
  neural.add(sparks);
  const sparkState = Array.from({ length: SPARKS }, (_, i) => ({
    curve: curves[i % curves.length],
    speed: 0.22 + rnd(i + 90) * 0.5,
    off: rnd(i + 400),
  }));
  const tmpV = new THREE.Vector3();

  // pedestal under the brain
  const ped = new THREE.Mesh(new THREE.CylinderGeometry(4.4, 4.6, 0.28, 48), new THREE.MeshStandardMaterial({ color: 0xe3e7ef, roughness: 0.6 }));
  ped.position.set(0, 0.2, 0);
  scene.add(ped);
  const pedRingMat = new THREE.MeshBasicMaterial({ color: 0x9aa7bd, transparent: true, opacity: 0.55 });
  const pedRing = new THREE.Mesh(new THREE.TorusGeometry(4.9, 0.05, 10, 64), pedRingMat);
  pedRing.rotation.x = Math.PI / 2;
  pedRing.position.set(0, 0.36, 0);
  scene.add(pedRing);
  const brainLabel = makeLabel('Central Brain', { height: 1.4, color: '#1d232c' });
  brainLabel.position.set(0, 9.9, 0);
  scene.add(brainLabel);

  // ---------- avatars ----------
  const avatarLayer = new THREE.Group();
  scene.add(avatarLayer);
  const seats = buildSeats();

  const AG = {
    leg: new THREE.CylinderGeometry(0.1, 0.085, 0.78, 10).translate(0, -0.39, 0),
    arm: new THREE.CylinderGeometry(0.075, 0.065, 0.62, 10).translate(0, -0.31, 0),
    torso: new THREE.CapsuleGeometry(0.24, 0.4, 6, 14),
    head: new THREE.SphereGeometry(0.185, 20, 16),
    hair: new THREE.SphereGeometry(0.196, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.52),
    neck: new THREE.CylinderGeometry(0.07, 0.085, 0.1, 8),
    ring: new THREE.TorusGeometry(0.62, 0.045, 8, 40),
  };
  const sharedPants = new THREE.MeshStandardMaterial({ color: 0x2b323c, roughness: 0.85 });
  const sharedShoes = new THREE.MeshStandardMaterial({ color: 0x1c1f24, roughness: 0.7 });
  const skinMats = SKIN.map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.75 }));
  const hairMats = HAIR.map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.9 }));
  const shirtMats = {};
  for (const [dept, col] of Object.entries(DEPT_COLORS)) shirtMats[dept] = new THREE.MeshStandardMaterial({ color: col, roughness: 0.8 });

  function makeAvatar(emp) {
    const root = new THREE.Group();
    root.userData.empId = emp.id;
    const skin = skinMats[emp.seq % skinMats.length];
    const hair = hairMats[(emp.seq * 3 + 1) % hairMats.length];
    const shirt = shirtMats[emp.department] || shirtMats['Operations and Automation'];

    const legL = new THREE.Group(); legL.position.set(-0.13, 0.8, 0);
    const legR = new THREE.Group(); legR.position.set(0.13, 0.8, 0);
    for (const lg of [legL, legR]) {
      const m = new THREE.Mesh(AG.leg, sharedPants);
      lg.add(m);
      const shoe = new THREE.Mesh(GEO.box, sharedShoes);
      shoe.scale.set(0.18, 0.1, 0.3);
      shoe.position.set(0, -0.77, 0.05);
      lg.add(shoe);
    }
    root.add(legL, legR);

    const torso = new THREE.Mesh(AG.torso, shirt);
    torso.position.y = 1.13;
    root.add(torso);
    // collar / badge
    const badge = new THREE.Mesh(GEO.box, MAT.white);
    badge.scale.set(0.12, 0.1, 0.03);
    badge.position.set(0.09, 1.28, 0.235);
    root.add(badge);

    const neck = new THREE.Mesh(AG.neck, skin);
    neck.position.y = 1.46;
    root.add(neck);
    const head = new THREE.Mesh(AG.head, skin);
    head.position.y = 1.63;
    root.add(head);
    const hairM = new THREE.Mesh(AG.hair, hair);
    hairM.position.y = 1.655;
    hairM.rotation.y = (emp.seq % 5) * 0.3;
    root.add(hairM);

    const armL = new THREE.Group(); armL.position.set(-0.32, 1.36, 0);
    const armR = new THREE.Group(); armR.position.set(0.32, 1.36, 0);
    for (const arm of [armL, armR]) {
      const sleeve = new THREE.Mesh(AG.arm, shirt);
      arm.add(sleeve);
      const hand = new THREE.Mesh(new THREE.SphereGeometry(0.065, 10, 8), skin);
      hand.position.y = -0.64;
      arm.add(hand);
      arm.rotation.z = arm === armL ? -0.1 : 0.1;
    }
    root.add(armL, armR);

    const sh = new THREE.Mesh(GEO.shadow, MAT.shadow);
    sh.rotation.x = -Math.PI / 2;
    sh.scale.set(1, 1, 1);
    sh.position.y = 0.02;
    root.add(sh);

    const ring = new THREE.Mesh(AG.ring, new THREE.MeshBasicMaterial({ color: 0x3353d1 }));
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.05;
    ring.visible = false;
    root.add(ring);

    avatarLayer.add(root);
    return {
      id: emp.id, root, legL, legR, armL, armR, ring,
      cur: new THREE.Vector3(), target: new THREE.Vector3(),
      yaw: Math.PI, targetYaw: Math.PI, moving: false, phase: emp.seq * 1.7, ring,
    };
  }

  const avatars = new Map();
  const desksBuilt = new Set();
  let selectedId = null;

  function setSelected(empId) {
    selectedId = empId;
    for (const [id, a] of avatars) a.ring.visible = id === empId;
  }

  function applyLive(live) {
    // ---- brain state ----
    const connected = Boolean(live.brain_connected);
    neural.visible = connected;
    glowShell.visible = connected;
    brainLight.visible = connected;
    pedRingMat.color.set(connected ? 0x2fcf77 : 0x9aa7bd);
    brainMat.color.set(connected ? 0xd0b7ab : 0xd4a09b);

    // ---- desks + avatars ----
    const byDept = {};
    for (const e of live.employees) (byDept[e.department] = byDept[e.department] || []).push(e);

    const deskTarget = new Map();
    for (const [dept, list] of Object.entries(byDept)) {
      if (dept === 'Management' || !DEPT_CENTERS[dept]) continue;
      const [cx, cz] = DEPT_CENTERS[dept];
      const { cols, rows } = deptGrid(list.length);
      list.forEach((e, i) => {
        const r = Math.floor(i / cols);
        const c = i % cols;
        const x = cx + (c - (cols - 1) / 2) * 4.7;
        const z = cz + (r - (rows - 1) / 2) * 5.0;
        deskTarget.set(e.id, { x, z: z + 1.3, yaw: Math.PI, deskX: x, deskZ: z, rot: 0 });
        if (!desksBuilt.has(e.id)) {
          desksBuilt.add(e.id);
          addDesk(x, z + 0.1, DEPT_COLORS[dept], 0);
        }
      });
    }
    // Manager's desk inside the Manager's office
    for (const e of byDept.Management || []) {
      if (!desksBuilt.has(e.id)) {
        desksBuilt.add(e.id);
        addDesk(-64, -2.7, DEPT_COLORS.Management, Math.PI, 1.15);
        addChair(-64, -3.85, 0);
      }
      deskTarget.set(e.id, { x: -64, z: -5.25, yaw: 0, deskX: -64, deskZ: -2.7, rot: Math.PI });
    }

    // ---- meeting destinations (only real scheduled/active meetings) ----
    const meetingById = {};
    for (const m of live.meetings || []) meetingById[m.id] = m;

    for (const e of live.employees) {
      let a = avatars.get(e.id);
      if (!a) {
        a = makeAvatar(e);
        avatars.set(e.id, a);
        const dt = deskTarget.get(e.id);
        if (dt) {
          a.cur.set(dt.x, 0.1, dt.z);
          a.target.set(dt.x, 0.1, dt.z);
          a.yaw = dt.yaw; a.targetYaw = dt.yaw;
          a.root.position.copy(a.cur);
          a.root.rotation.y = a.yaw;
        }
      }
      let dest = deskTarget.get(e.id);
      if (e.meeting && ROOMS[e.meeting.room]) {
        const m = meetingById[e.meeting.id];
        const idx = m ? Math.max(0, m.attendees.indexOf(e.id)) : 0;
        const roomSeats = seats[e.meeting.room];
        const s = roomSeats[idx % roomSeats.length];
        dest = { x: s.x, z: s.z, yaw: s.yaw };
      }
      if (!dest) continue;
      const nx = dest.x, nz = dest.z;
      if (Math.abs(a.target.x - nx) > 0.05 || Math.abs(a.target.z - nz) > 0.05) {
        a.target.set(nx, 0.1, nz);
        a.targetYaw = dest.yaw;
        a.moving = true;
      }
    }
    setSelected(selectedId);
  }

  // ---------- picking ----------
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let downPt = null;
  const dom = renderer.domElement;
  dom.style.touchAction = 'none';

  function pickAt(clientX, clientY) {
    const rect = dom.getBoundingClientRect();
    ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(ndc, camera);
    const roots = Array.from(avatars.values()).map((a) => a.root);
    const hits = raycaster.intersectObjects(roots, true);
    if (!hits.length) return null;
    let o = hits[0].object;
    while (o && !o.userData.empId) o = o.parent;
    return o ? o.userData.empId : null;
  }

  function onPointerDown(e) { downPt = { x: e.clientX, y: e.clientY }; }
  function onPointerUp(e) {
    if (!downPt) return;
    const moved = Math.hypot(e.clientX - downPt.x, e.clientY - downPt.y);
    downPt = null;
    if (moved > 7) return;
    const id = pickAt(e.clientX, e.clientY);
    if (id) {
      setSelected(id);
      if (typeof onSelect === 'function') onSelect(id);
    }
  }
  dom.addEventListener('pointerdown', onPointerDown);
  dom.addEventListener('pointerup', onPointerUp);

  // ---------- camera presets ----------
  let tween = null;
  function setView(name) {
    const v = VIEWS[name] || VIEWS.overview;
    tween = { pos: new THREE.Vector3(...v.pos), tgt: new THREE.Vector3(...v.tgt) };
  }

  // ---------- resize ----------
  function resize() {
    const w = container.clientWidth || 1;
    const h = container.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  const ro = new ResizeObserver(resize);
  ro.observe(container);
  resize();

  // ---------- render loop ----------
  let raf = 0;
  let last = performance.now();
  const clock = new THREE.Clock();
  let disposed = false;
  const targetQ = new THREE.Quaternion();
  const euler = new THREE.Euler(0, 0, 0, 'YXZ');

  function frame() {
    if (disposed) return;
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, clock.getDelta());
    const t = clock.elapsedTime;

    // brain float + neural pulse
    brainHolder.position.y = BRAIN_POS.y + Math.sin(t * 0.9) * 0.18;
    brainHolder.rotation.y = Math.sin(t * 0.22) * 0.16;
    if (neural.visible) {
      brainMat.emissiveIntensity = 0.55 + 0.3 * Math.sin(t * 2.4) + 0.12 * Math.sin(t * 7.1);
      glowShell.material.opacity = 0.055 + 0.03 * Math.sin(t * 2.4);
      brainLight.intensity = 34 + 22 * Math.sin(t * 2.4);
      for (let i = 0; i < SPARKS; i++) {
        const s = sparkState[i];
        const u = (s.off + t * s.speed) % 1;
        s.curve.getPoint(u, tmpV);
        sparkPos[i * 3] = tmpV.x;
        sparkPos[i * 3 + 1] = tmpV.y;
        sparkPos[i * 3 + 2] = tmpV.z;
      }
      sparkGeo.attributes.position.needsUpdate = true;
      lineMat.opacity = 0.2 + 0.14 * Math.sin(t * 3.1);
    } else {
      brainMat.emissiveIntensity = 0;
      brainLight.intensity = 0;
    }

    // avatars
    for (const a of avatars.values()) {
      if (a.moving) {
        const dx = a.target.x - a.cur.x;
        const dz = a.target.z - a.cur.z;
        const dist = Math.hypot(dx, dz);
        if (dist < 0.08) {
          a.cur.copy(a.target);
          a.moving = false;
        } else {
          const step = Math.min(dist, 3.1 * dt);
          a.cur.x += (dx / dist) * step;
          a.cur.z += (dz / dist) * step;
          a.targetYaw = Math.atan2(dx, dz);
        }
      }
      // yaw smoothing (shortest arc)
      let dy = a.targetYaw - a.yaw;
      while (dy > Math.PI) dy -= Math.PI * 2;
      while (dy < -Math.PI) dy += Math.PI * 2;
      a.yaw += dy * Math.min(1, dt * 8);
      a.root.position.copy(a.cur);
      a.root.rotation.y = a.yaw;
      const sw = a.moving ? Math.sin(t * 9 + a.phase) * 0.55 : 0;
      const k = Math.min(1, dt * 10);
      a.legL.rotation.x += (sw - a.legL.rotation.x) * k;
      a.legR.rotation.x += (-sw - a.legR.rotation.x) * k;
      a.armL.rotation.x += (-sw * 0.7 - a.armL.rotation.x) * k;
      a.armR.rotation.x += (sw * 0.7 - a.armR.rotation.x) * k;
    }

    // camera tween
    if (tween) {
      const k = 1 - Math.exp(-5.5 * dt);
      camera.position.lerp(tween.pos, k);
      controls.target.lerp(tween.tgt, k);
      if (camera.position.distanceTo(tween.pos) < 0.25 && controls.target.distanceTo(tween.tgt) < 0.15) tween = null;
    }
    controls.update();
    renderer.render(scene, camera);
  }
  raf = requestAnimationFrame(frame);

  function dispose() {
    disposed = true;
    cancelAnimationFrame(raf);
    ro.disconnect();
    dom.removeEventListener('pointerdown', onPointerDown);
    dom.removeEventListener('pointerup', onPointerUp);
    controls.dispose();
    scene.traverse((o) => {
      if (o.geometry && o.geometry !== GEO.box) o.geometry.dispose();
      if (o.material) {
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (const m of mats) { if (m.map) m.map.dispose(); m.dispose(); }
      }
    });
    renderer.dispose();
    if (dom.parentNode) dom.parentNode.removeChild(dom);
  }

  return {
    applyLive,
    setView,
    select: setSelected,
    resize,
    dispose,
    canvas: dom,
  };
}
