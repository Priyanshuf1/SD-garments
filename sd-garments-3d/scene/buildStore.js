/**
 * 3-Sided Flagship ArchViz 3D Builder — SD GARMENTS
 *   - Front (+Z): SD GARMENTS · Kids Wear  (exact original store replica)
 *   - Left  (-X): SD GARMENTS · Mens Wear  (kurta, shirt & pant, Nehru jacket)
 *   - Right (+X): SD GARMENTS · Women Wear (saree, lehenga, kurti & palazzo)
 *   - Back  (-Z): Clean dark charcoal ACP rear elevation with service door
 *
 * Units: 1 unit = 1 meter  |  Ground: Y = 0.00  |  Footprint: 8.40 × 8.40 m
 */

import * as THREE from '../vendor/three/store-engine.min.js?v=1';
import { batchStore } from './batch.js?v=1';
const { FontLoader, TextGeometry } = THREE;
const yieldToPage = () => globalThis.scheduler?.yield?.() ?? new Promise(resolve => setTimeout(resolve,0));

const TEX_BASE = './assets/textures_pbr/';
const FONT_BASE = './assets/fonts/';

function loadTex(loader, file, isColor = true, repeat = null, pending = null, compact = false) {
  let resolveFn;
  if (pending) pending.push(new Promise((res) => { resolveFn = res; }));
  const ready = () => {
    resolveFn?.();
    window.dispatchEvent(new Event('sd3d-tex-ready'));
  };
  const tex = loader.load(TEX_BASE + file, async loaded => {
    const image = loaded.image;
    const limit = compact ? 384 : 768;
    const scale = limit / Math.max(image.width,image.height);
    // Resize off-thread before upload. Keep the original if the browser
    // cannot provide a correctly oriented ImageBitmap.
    if (scale < 1 && typeof createImageBitmap === 'function') {
      loaded.image = null;
      try {
        loaded.image = await createImageBitmap(image, {
          imageOrientation:'flipY', resizeQuality:'medium',
          resizeWidth:Math.max(1,Math.round(image.width*scale)),
          resizeHeight:Math.max(1,Math.round(image.height*scale))
        });
        loaded.flipY = false;
      } catch { loaded.image = image; }
      loaded.needsUpdate = true;
    }
    ready();
  }, undefined, ready);
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.anisotropy = (typeof matchMedia === 'function' && matchMedia('(pointer: coarse), (max-width: 768px)').matches) ? 1 : 4;
  if (repeat) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repeat[0], repeat[1]);
  }
  return tex;
}

function makeSpotConeTexture() {
  const w = 256, h = 256;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  const g = ctx.createRadialGradient(w / 2, 0, 2, w / 2, 34, 178);
  g.addColorStop(0.0, 'rgba(255, 232, 184, 0.78)');
  g.addColorStop(0.24, 'rgba(255, 206, 128, 0.34)');
  g.addColorStop(0.58, 'rgba(255, 180, 96, 0.10)');
  g.addColorStop(1.0, 'rgba(255, 168, 80, 0.0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.moveTo(w * 0.43, 0); ctx.lineTo(w * 0.57, 0);
  ctx.lineTo(w * 0.99, h); ctx.lineTo(w * 0.01, h);
  ctx.closePath(); ctx.fill();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function makeLinearAOTexture() {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 128;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, 128);
  g.addColorStop(0.0, 'rgba(0,0,0,0.68)');
  g.addColorStop(0.45, 'rgba(0,0,0,0.26)');
  g.addColorStop(1.0, 'rgba(0,0,0,0.0)');
  ctx.fillStyle = g; ctx.fillRect(0, 0, 64, 128);
  return new THREE.CanvasTexture(c);
}

function buildSDMonogram3D(size, depth, mat) {
  const group = new THREE.Group();
  const map = (nx, ny) => [(nx - 0.5) * size, (0.5 - ny) * size];

  const ul = new THREE.Shape();
  let p = map(0.15, 0.14); ul.moveTo(p[0], p[1]);
  p = map(0.50, 0.14); ul.lineTo(p[0], p[1]);
  let cp1 = map(0.57, 0.14), cp2 = map(0.62, 0.15), end = map(0.66, 0.17);
  ul.bezierCurveTo(cp1[0], cp1[1], cp2[0], cp2[1], end[0], end[1]);
  cp1 = map(0.50, 0.21); cp2 = map(0.32, 0.28); end = map(0.32, 0.40);
  ul.bezierCurveTo(cp1[0], cp1[1], cp2[0], cp2[1], end[0], end[1]);
  cp1 = map(0.32, 0.49); cp2 = map(0.46, 0.51); end = map(0.56, 0.52);
  ul.bezierCurveTo(cp1[0], cp1[1], cp2[0], cp2[1], end[0], end[1]);
  cp1 = map(0.62, 0.53); cp2 = map(0.61, 0.59); end = map(0.54, 0.63);
  ul.bezierCurveTo(cp1[0], cp1[1], cp2[0], cp2[1], end[0], end[1]);
  cp1 = map(0.40, 0.71); cp2 = map(0.24, 0.79); end = map(0.15, 0.82);
  ul.bezierCurveTo(cp1[0], cp1[1], cp2[0], cp2[1], end[0], end[1]);
  ul.closePath();

  const lr = new THREE.Shape();
  p = map(0.11, 0.90); lr.moveTo(p[0], p[1]);
  p = map(0.34, 0.86); lr.lineTo(p[0], p[1]);
  p = map(0.49, 0.86); lr.lineTo(p[0], p[1]);
  cp1 = map(0.74, 0.86); cp2 = map(0.89, 0.71); end = map(0.89, 0.50);
  lr.bezierCurveTo(cp1[0], cp1[1], cp2[0], cp2[1], end[0], end[1]);
  cp1 = map(0.89, 0.39); cp2 = map(0.86, 0.31); end = map(0.81, 0.25);
  lr.bezierCurveTo(cp1[0], cp1[1], cp2[0], cp2[1], end[0], end[1]);
  p = map(0.92, 0.12); lr.lineTo(p[0], p[1]);
  p = map(0.70, 0.20); lr.lineTo(p[0], p[1]);
  cp1 = map(0.55, 0.26); cp2 = map(0.42, 0.33); end = map(0.45, 0.39);
  lr.bezierCurveTo(cp1[0], cp1[1], cp2[0], cp2[1], end[0], end[1]);
  cp1 = map(0.48, 0.44); cp2 = map(0.73, 0.43); end = map(0.74, 0.56);
  lr.bezierCurveTo(cp1[0], cp1[1], cp2[0], cp2[1], end[0], end[1]);
  cp1 = map(0.75, 0.71); cp2 = map(0.36, 0.83); end = map(0.11, 0.90);
  lr.bezierCurveTo(cp1[0], cp1[1], cp2[0], cp2[1], end[0], end[1]);
  lr.closePath();

  const cfg = { depth, bevelEnabled: true, bevelThickness: 0.008, bevelSize: 0.005, bevelSegments: 1, curveSegments: 8 };
  for (const sh of [ul, lr]) {
    const m = new THREE.Mesh(new THREE.ExtrudeGeometry(sh, cfg), mat);
    m.castShadow = true; m.receiveShadow = true;
    group.add(m);
  }
  return group;
}

/** Articulated mannequin supporting kids, mens (kurta/shirt+pant/nehru), and women (saree/lehenga/kurti). */
function buildMannequin(detail, { height, topMat, bottomMat, style = 'casual', shawlMat = null, pose = 0 }) {
  const g = new THREE.Group();
  const s = height / 1.24;
  const skinWhite = detail({ color: 0xe3dfd8, roughness: 0.48, metalness: 0.04 });
  const headBronze = detail({ color: 0xa6643a, roughness: 0.16, metalness: 0.92 });
  const basePlate = detail({ color: 0x8e9298, roughness: 0.28, metalness: 0.82 });

  const plate = new THREE.Mesh(new THREE.CylinderGeometry(0.115 * s, 0.122 * s, 0.014 * s, 24), basePlate);
  plate.position.y = 0.007 * s; g.add(plate);

  const isSkirtLike = style === 'dress' || style === 'saree' || style === 'lehenga';
  const isLongTop = style === 'kurta' || style === 'kurti';
  const shoulderW = style === 'men' || style === 'kurta' ? 1.18 : (style === 'saree' || style === 'lehenga' || style === 'kurti' ? 0.98 : 1.06);

  for (const side of [-1, 1]) {
    const lx = side * 0.052 * s;
    const lz = pose === 1 && side === 1 ? 0.022 * s : 0;
    const foot = new THREE.Mesh(new THREE.SphereGeometry(0.032 * s, 12, 8), skinWhite);
    foot.scale.set(0.82, 0.55, 1.9); foot.position.set(lx, 0.022 * s, 0.030 * s + lz); g.add(foot);
    const pts = style === 'dress'
      ? [new THREE.Vector2(0.022 * s, 0), new THREE.Vector2(0.028 * s, 0.14 * s), new THREE.Vector2(0.036 * s, 0.28 * s), new THREE.Vector2(0.044 * s, 0.52 * s)]
      : [new THREE.Vector2(0.031 * s, 0), new THREE.Vector2(0.038 * s, 0.18 * s), new THREE.Vector2(0.044 * s, 0.34 * s), new THREE.Vector2(0.049 * s, 0.48 * s)];
    const leg = new THREE.Mesh(new THREE.LatheGeometry(pts, 14), style === 'dress' ? skinWhite : bottomMat);
    leg.position.set(lx, 0.026 * s, lz); leg.castShadow = true; g.add(leg);
  }

  if (style === 'dress') {
    const skirt = new THREE.Mesh(new THREE.LatheGeometry([
      new THREE.Vector2(0.22 * s, 0), new THREE.Vector2(0.18 * s, 0.12 * s), new THREE.Vector2(0.135 * s, 0.26 * s), new THREE.Vector2(0.095 * s, 0.38 * s),
    ], 22), bottomMat);
    skirt.position.y = 0.37 * s; skirt.castShadow = true; g.add(skirt);
  } else if (style === 'lehenga' || style === 'saree') {
    // Full ankle-length floor drape skirt!
    const topR = style === 'saree' ? 0.102 * s : 0.098 * s;
    const botR = style === 'saree' ? 0.165 * s : 0.245 * s;
    const skirt = new THREE.Mesh(new THREE.LatheGeometry([
      new THREE.Vector2(botR, 0), new THREE.Vector2(botR * 0.86, 0.22 * s),
      new THREE.Vector2(botR * 0.68, 0.44 * s), new THREE.Vector2(topR, 0.62 * s),
    ], 24), bottomMat);
    skirt.position.y = 0.045 * s; skirt.castShadow = true; g.add(skirt);
  } else if (isLongTop) {
    // Knee-length traditional kurta / kurti tunic skirt
    const tunic = new THREE.Mesh(new THREE.CylinderGeometry(0.105 * s, 0.145 * s, 0.36 * s, 18), topMat);
    tunic.scale.set(1.04, 1.0, 0.72);
    tunic.position.y = 0.46 * s; tunic.castShadow = true; g.add(tunic);
  } else {
    const pelvis = new THREE.Mesh(new THREE.CylinderGeometry(0.100 * s, 0.106 * s, 0.14 * s, 16), bottomMat);
    pelvis.position.y = 0.54 * s; pelvis.castShadow = true; g.add(pelvis);
  }

  const torso = new THREE.Mesh(new THREE.LatheGeometry([
    new THREE.Vector2(0.088 * s, 0), new THREE.Vector2(0.084 * s, 0.12 * s),
    new THREE.Vector2(0.108 * s, 0.26 * s), new THREE.Vector2(0.118 * s, 0.35 * s), new THREE.Vector2(0.046 * s, 0.38 * s),
  ], 18), topMat);
  torso.position.y = 0.60 * s; torso.scale.set(shoulderW, 1.0, 0.72); torso.castShadow = true; g.add(torso);

  // Diagonal draped saree pallu / festive dupatta!
  if (shawlMat) {
    const pallu = new THREE.Mesh(new THREE.BoxGeometry(0.115 * s, 0.52 * s, 0.025 * s), shawlMat);
    pallu.position.set(-0.02 * s, 0.74 * s, 0.095 * s);
    pallu.rotation.z = -0.34; pallu.rotation.x = 0.08;
    g.add(pallu);
    const tail = new THREE.Mesh(new THREE.BoxGeometry(0.115 * s, 0.46 * s, 0.022 * s), shawlMat);
    tail.position.set(-0.10 * s, 0.54 * s, -0.088 * s);
    tail.rotation.z = 0.06; g.add(tail);
  }

  const sleeveLen = (style === 'kurta' || style === 'men') ? 0.24 * s : 0.11 * s;
  for (const side of [-1, 1]) {
    const sh = new THREE.Mesh(new THREE.SphereGeometry(0.036 * s, 12, 10), isSkirtLike && style !== 'saree' ? skinWhite : topMat);
    sh.position.set(side * 0.122 * s * shoulderW, 0.905 * s, 0); g.add(sh);
    if (style !== 'dress' && style !== 'lehenga') {
      const sleeve = new THREE.Mesh(new THREE.CylinderGeometry(0.036 * s, 0.030 * s, sleeveLen, 12), topMat);
      sleeve.position.set(side * (0.128 * s * shoulderW), 0.90 * s - sleeveLen * 0.48, 0);
      sleeve.rotation.z = side * 0.12; g.add(sleeve);
    }
    const arm = new THREE.Mesh(new THREE.LatheGeometry([
      new THREE.Vector2(0.017 * s, 0), new THREE.Vector2(0.022 * s, 0.12 * s),
      new THREE.Vector2(0.026 * s, 0.24 * s), new THREE.Vector2(0.028 * s, 0.34 * s),
    ], 12), skinWhite);
    arm.position.set(side * 0.132 * s * shoulderW, 0.57 * s, pose === 1 && side === -1 ? 0.03 * s : 0.008 * s);
    arm.rotation.z = side * 0.08; arm.rotation.x = side === 1 ? -0.06 : -0.10; g.add(arm);
  }

  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.032 * s, 0.036 * s, 0.075 * s, 14), skinWhite);
  neck.position.y = 0.99 * s; g.add(neck);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.092 * s, 12, 10), headBronze);
  head.position.y = 1.12 * s; head.scale.set(0.82, 1.12, 0.92); head.castShadow = true; g.add(head);
  return g;
}

/** Boutique floor hanging garment rack for Mens & Women showrooms. */
function buildGarmentRack(detail, colors, matFrame, isSaree = false) {
  const g = new THREE.Group();
  const baseMat = detail({ color: 0x3b2a1e, roughness: 0.6 });
  // Stand legs + crossbar
  const base = new THREE.Mesh(new THREE.BoxGeometry(1.12, 0.05, 0.34), baseMat);
  base.position.y = 0.025; g.add(base);
  for (const sx of [-0.50, 0.50]) {
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, 1.38, 10), matFrame);
    leg.position.set(sx, 0.72, 0); g.add(leg);
  }
  const rail = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, 1.06, 10), matFrame);
  rail.rotation.z = Math.PI / 2; rail.position.y = 1.40; g.add(rail);

  // Draped hanging garments / sarees on brass hangers
  colors.forEach((col, i) => {
    const gx = -0.32 + i * 0.32;
    const mat = detail({ color: col, roughness: isSaree ? 0.42 : 0.78, metalness: isSaree ? 0.14 : 0.02 });
    const hook = new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.006, 0.08, 6), matFrame);
    hook.position.set(gx, 1.37, 0); g.add(hook);
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.24, isSaree ? 1.02 : 0.72, 0.10), mat);
    body.position.set(gx, isSaree ? 0.84 : 0.96, 0); g.add(body);
    if (isSaree) {
      // Gold zari border accent across draped saree bottom
      const zari = new THREE.Mesh(new THREE.BoxGeometry(0.245, 0.08, 0.105),
        detail({ color: 0xc9a349, roughness: 0.35, metalness: 0.72 }));
      zari.position.set(gx, 0.40, 0); g.add(zari);
    }
  });
  return g;
}

function buildBranchingFicusPlant(detail) {
  const g = new THREE.Group();
  const potMat = detail({ color: 0x263254, roughness: 0.44, metalness: 0.08 });
  const soilMat = detail({ color: 0x2e2116, roughness: 0.96 });
  const barkMat = detail({ color: 0x4b3826, roughness: 0.92 });
  const pot = new THREE.Mesh(new THREE.LatheGeometry([
    new THREE.Vector2(0, 0), new THREE.Vector2(0.082, 0), new THREE.Vector2(0.118, 0.22), new THREE.Vector2(0.125, 0.238), new THREE.Vector2(0.110, 0.22),
  ], 18), potMat);
  g.add(pot);
  const soil = new THREE.Mesh(new THREE.CircleGeometry(0.106, 16), soilMat);
  soil.rotation.x = -Math.PI / 2; soil.position.y = 0.212; g.add(soil);

  const leafShape = new THREE.Shape();
  leafShape.moveTo(0, 0); leafShape.quadraticCurveTo(0.028, 0.028, 0.020, 0.068);
  leafShape.quadraticCurveTo(0.008, 0.095, 0, 0.112);
  leafShape.quadraticCurveTo(-0.008, 0.095, -0.020, 0.068);
  leafShape.quadraticCurveTo(-0.028, 0.028, 0, 0);
  const leafGeo = new THREE.ShapeGeometry(leafShape, 2);
  const lp = leafGeo.attributes.position;
  for (let i = 0; i < lp.count; i++) lp.setZ(i, -lp.getY(i) * lp.getY(i) * 1.45);
  leafGeo.computeVertexNormals();

  const leafMats = [
    detail({ color: 0x2d4e23, roughness: 0.34, side: THREE.DoubleSide }),
    detail({ color: 0x3b632c, roughness: 0.38, side: THREE.DoubleSide }),
    detail({ color: 0x4b7433, roughness: 0.42, side: THREE.DoubleSide }),
  ];
  let seed = 42;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const trunkCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0.20, 0), new THREE.Vector3(0.015, 0.36, -0.01),
    new THREE.Vector3(-0.01, 0.54, 0.012), new THREE.Vector3(0.008, 0.68, -0.005),
  ]);
  g.add(new THREE.Mesh(new THREE.TubeGeometry(trunkCurve, 10, 0.012, 6, false), barkMat));
  for (let b = 0; b < 5; b++) {
    const ang = b * (Math.PI * 2 / 5) + rnd() * 0.4;
    const hS = 0.34 + (b / 5) * 0.30;
    const sPt = trunkCurve.getPoint(Math.min(0.95, (hS - 0.20) / 0.48));
    const reach = 0.14 + rnd() * 0.10;
    const br = new THREE.CatmullRomCurve3([
      sPt,
      new THREE.Vector3(sPt.x + Math.cos(ang) * reach * 0.55, hS + 0.09, sPt.z + Math.sin(ang) * reach * 0.55),
      new THREE.Vector3(sPt.x + Math.cos(ang) * reach, hS + 0.14 + rnd() * 0.07, sPt.z + Math.sin(ang) * reach),
    ]);
    g.add(new THREE.Mesh(new THREE.TubeGeometry(br, 8, 0.0055, 5, false), barkMat));
    for (let li = 0; li < 10; li++) {
      const leaf = new THREE.Mesh(leafGeo, leafMats[(b + li) % 3]);
      leaf.position.copy(br.getPoint(0.32 + (li / 9) * 0.68));
      const sc = 0.68 + rnd() * 0.52; leaf.scale.set(sc, sc, sc);
      leaf.rotation.set(-0.7 + rnd() * 0.8, ang + (rnd() - 0.5) * 2.4, (rnd() - 0.5) * 0.6);
      g.add(leaf);
    }
  }
  return g;
}

function buildToyScooter(detail, bodyColor, accentColor) {
  const g = new THREE.Group();
  const bodyMat = detail({ color: bodyColor, roughness: 0.22, metalness: 0.08, clearcoat: 0.8 });
  const accentMat = detail({ color: accentColor, roughness: 0.25, metalness: 0.08, clearcoat: 0.8 });
  const darkMat = detail({ color: 0x1e2024, roughness: 0.72 });
  const chromeMat = detail({ color: 0xd9dde2, roughness: 0.16, metalness: 0.92 });
  for (const wz of [-0.19, 0.21]) {
    const tire = new THREE.Mesh(new THREE.TorusGeometry(0.078, 0.024, 10, 16), darkMat);
    tire.rotation.y = Math.PI / 2; tire.position.set(0, 0.10, wz); g.add(tire);
  }
  const deck = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.12, 0.36, 14), bodyMat);
  deck.rotation.x = Math.PI / 2; deck.position.set(0, 0.19, -0.04); deck.scale.set(1, 1, 0.68); g.add(deck);
  const rear = new THREE.Mesh(new THREE.SphereGeometry(0.14, 14, 10), accentMat);
  rear.position.set(0, 0.25, -0.18); rear.scale.set(0.95, 0.78, 1.05); g.add(rear);
  const apron = new THREE.Mesh(new THREE.SphereGeometry(0.135, 14, 10), bodyMat);
  apron.position.set(0, 0.28, 0.18); apron.scale.set(0.92, 1.18, 0.44); apron.rotation.x = -0.22; g.add(apron);
  const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.34, 8), chromeMat);
  bar.rotation.z = Math.PI / 2; bar.position.set(0, 0.47, 0.13); g.add(bar);
  return g;
}

function buildToyCar(detail, color = 0x9e1c20) {
  const g = new THREE.Group();
  const bodyMat = detail({ color, roughness: 0.20, metalness: 0.36, clearcoat: 1.0 });
  const trimMat = detail({ color: 0x1e2024, roughness: 0.68 });
  const glassMat = detail({ color: 0x202a30, roughness: 0.06, transparent: true, opacity: 0.78 });
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.17, 0.72), bodyMat);
  body.position.set(0, 0.18, 0); g.add(body);
  const hood = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.08, 0.32), bodyMat);
  hood.position.set(0, 0.26, 0.19); hood.rotation.x = 0.08; g.add(hood);
  const ws = new THREE.Mesh(new THREE.BoxGeometry(0.39, 0.13, 0.03), glassMat);
  ws.position.set(0, 0.33, 0.08); ws.rotation.x = -0.45; g.add(ws);
  for (const wx of [-0.23, 0.23]) for (const wz of [-0.22, 0.22]) {
    const tire = new THREE.Mesh(new THREE.TorusGeometry(0.078, 0.026, 10, 14), trimMat);
    tire.rotation.y = Math.PI / 2; tire.position.set(wx, 0.10, wz); g.add(tire);
  }
  return g;
}

// Keep dynamic point lighting on phones without the full image-based
// reflection and normal-map pipeline. Materials stay live for night mode.
export function litMaterial(compact, options) {
  if (!compact) return new THREE.MeshStandardMaterial(options);
  const {roughness, metalness, normalMap, normalScale, roughnessMap, ...diffuse} = options;
  return new THREE.MeshLambertMaterial(diffuse);
}

export async function buildSDGarmentsStore(mode = 'day', compact = false) {
  const lit = options => litMaterial(compact, options);
  // Small, non-reactive props can share a single material per finish.
  const finishes = new Map();
  function detail(options) {
    const key = JSON.stringify(options);
    if (!finishes.has(key)) {
      const {clearcoat, ...surface} = options;
      const material = clearcoat && !compact ? new THREE.MeshPhysicalMaterial(options) : lit(surface);
      finishes.set(key,material);
    }
    return finishes.get(key);
  }
  const texLoader = new THREE.TextureLoader();
  const fontLoader = new FontLoader();
  const fonts = Promise.all([
    fontLoader.loadAsync(FONT_BASE + 'sd_main.json'),
    fontLoader.loadAsync(FONT_BASE + 'sd_kids.json'),
  ]);

  const root = new THREE.Group();
  root.name = 'SD_Garments_Flagship';

  const reactive = {
    mode,
    acpMats: [], acpSolidMats: [],
    signFaceMat: null, signSideMat: null, haloBackMat: null,
    haloMeshes: [], spotWashMats: [], downlightMats: [],
    bladeFaceMat: null, alcoveMat: null, sdWallMat: null,
    shelfMats: [], flutedMat: null, omMat: null,
    counterLedMat: null, ceilingLedMat: null,
    intWallMat: null, intCeilMat: null, sdLogoMat: null, glassMat: null,
  };

  const texPending = [];
  const lt = (f, c = true, r = null) => compact && !c ? null : loadTex(texLoader, f, c, r, texPending, compact);

  // Shared PBR maps
  const acpUpperMap = lt('acp_upper_albedo.webp', true);
  const acpUpperRough = lt('acp_upper_rough.webp', false);
  const acpUpperNorm = lt('acp_upper_normal.webp', false);
  const acpLowerMap = lt('acp_lower_albedo.webp', true);
  const acpLowerRough = lt('acp_lower_rough.webp', false);
  const acpLowerNorm = lt('acp_lower_normal.webp', false);
  const acpPillarMap = lt('acp_pillar_albedo.webp', true);
  const acpPillarRough = lt('acp_pillar_rough.webp', false);
  const acpPillarNorm = lt('acp_pillar_normal.webp', false);
  const acpSideMap = lt('acp_side_albedo.webp', true);
  const acpSideRough = lt('acp_side_rough.webp', false);
  const acpSideNorm = lt('acp_side_normal.webp', false);

  const stepsMap = lt('steps_albedo.webp', true, [2.6, 1]);
  const stepsNorm = lt('steps_normal.webp', false, [2.6, 1]);
  const riserMap = lt('steps_riser_albedo.webp', true, [2.6, 1]);
  const riserNorm = lt('steps_riser_normal.webp', false, [2.6, 1]);
  const graniteDarkMap = lt('granite_dark.webp', true, [2.8, 1]);

  const goldAlcoveMap = lt('gold_alcove_real.webp', true);
  const goldBrushRough = lt('gold_brushed_rough.webp', false);
  const goldBrushNorm = lt('gold_brushed_normal.webp', false);
  const sdLogoWallMap = lt('sd_logo_wall_real.webp', true);
  const bladeFaceMap = lt('blade_sign_real.webp', true);
  const omPlaqueMap = lt('om_plaque_real.webp', true);
  const flutedMap = lt('fluted_wood_real.webp', true, [2.0, 1]);
  const flutedNorm = lt('fluted_wood_normal.webp', false, [2.0, 1]);
  const tileFloorMap = lt('tile_floor_real.webp', true, [2.4, 1.8]);
  const solarMap = lt('solar_panel_real.webp', true);
  const solarNorm = lt('solar_panel_normal.webp', false);

  // Wing-specific textures
  const tGirls = lt('shelves_girls_real.webp', true);
  const tBoys = lt('shelves_boys_real.webp', true);
  const tGirlSkirt = lt('girl_skirt_real.webp', true);
  const tBoyShirt = lt('boy_shirt_real.webp', true);

  const tMenKurtaShelf = lt('shelves_mens_kurta.webp', true);
  const tMenShirtShelf = lt('shelves_mens_shirts.webp', true);
  const tMenKurtaIvory = lt('men_kurta_ivory.webp', true);
  const tMenShirtBlue = lt('men_shirt_blue.webp', true);
  const tMenNehruMaroon = lt('men_nehru_maroon.webp', true);

  const tWomenSareeShelf = lt('shelves_women_saree.webp', true);
  const tWomenKurtiShelf = lt('shelves_women_kurti.webp', true);
  const tWomenSareeRed = lt('women_saree_red.webp', true);
  const tWomenLehengaTeal = lt('women_lehenga_teal.webp', true);
  const tWomenKurtiRose = lt('women_kurti_rose.webp', true);

  const [fontMain, fontKids] = await fonts;

  // Shared materials
  const makeAcpMat = (map, roughMap, normalMap) => {
    const m = lit({
      color: 0xffffff, map, roughnessMap: roughMap, normalMap,
      normalScale: new THREE.Vector2(0.55, 0.55), metalness: 0.36, roughness: 0.85,
    });
    reactive.acpMats.push(m);
    return m;
  };
  const matAcpUpper = makeAcpMat(acpUpperMap, acpUpperRough, acpUpperNorm);
  const matAcpLower = makeAcpMat(acpLowerMap, acpLowerRough, acpLowerNorm);
  const matAcpPillar = makeAcpMat(acpPillarMap, acpPillarRough, acpPillarNorm);
  const matAcpSide = makeAcpMat(acpSideMap, acpSideRough, acpSideNorm);
  const matAcpSolid = lit({ color: 0x3b3e42, roughness: 0.48, metalness: 0.34 });
  reactive.acpSolidMats.push(matAcpSolid);

  const matRoof = lit({ color: 0x5c5f63, roughness: 0.90, metalness: 0.04 });
  const matStepsTread = lit({ map: stepsMap, normalMap: stepsNorm, normalScale: new THREE.Vector2(0.65, 0.65), roughness: 0.86, metalness: 0.03 });
  const matStepsRiser = lit({ map: riserMap, normalMap: riserNorm, normalScale: new THREE.Vector2(0.75, 0.75), roughness: 0.90, metalness: 0.02 });
  const stepBoxMats = [matStepsRiser, matStepsRiser, matStepsTread, matStepsRiser, matStepsRiser, matStepsRiser];
  const matGraniteDark = lit({ map: graniteDarkMap, roughness: 0.38, metalness: 0.14 });
  const matBrassFrame = lit({ color: 0xb99648, roughnessMap: goldBrushRough, normalMap: goldBrushNorm, normalScale: new THREE.Vector2(0.18, 0.18), roughness: 0.56, metalness: 0.80 });
  const matChrome = lit({ color: 0xd4d8de, roughness: 0.18, metalness: 0.92 });
  const matWhiteTrim = lit({ color: 0xdcdad2, roughness: 0.42, metalness: 0.12 });
  const matDarkTrim = lit({ color: 0x1e2024, roughness: 0.52, metalness: 0.30 });

  const matGlass = compact ? lit({color:0xb8d0ce, transparent:true, opacity:0.23, depthWrite:false, side:THREE.DoubleSide}) : new THREE.MeshPhysicalMaterial({
    color: 0xb8d0ce, roughness: 0.04, metalness: 0.08, clearcoat: 1.0, clearcoatRoughness: 0.04,
    ior: 1.52, reflectivity: 0.9, transparent: true, opacity: 0.23, depthWrite: false, side: THREE.DoubleSide,
  });
  reactive.glassMat = matGlass;

  const matSignFace = lit({ color: 0xd8bc82, roughness: 0.24, metalness: 0.84, emissive: 0x423010, emissiveIntensity: 0.0 });
  const matSignSide = lit({ color: 0x866b3c, roughness: 0.34, metalness: 0.78 });
  const matHaloBack = lit({ color: 0xffefc2, emissive: 0xffd278, emissiveIntensity: 0.06, roughness: 0.5 });
  const matHaloOuter = new THREE.MeshBasicMaterial({ color: 0xffd178, transparent: true, opacity: 0.0, depthWrite: false, blending: THREE.AdditiveBlending });
  const matSDLogoGold = lit({ color: 0xcba852, roughness: 0.25, metalness: 0.84, emissive: 0x886820, emissiveIntensity: 0.02 });
  const matDownlightLens = lit({ color: 0xfff5dc, emissive: 0xffd996, emissiveIntensity: 1.15, roughness: 0.18 });
  const matLightWash = new THREE.MeshBasicMaterial({ map: makeSpotConeTexture(), transparent: true, opacity: 0.0, depthWrite: false, blending: THREE.AdditiveBlending });
  const aoTex = makeLinearAOTexture();
  const matAO = new THREE.MeshBasicMaterial({ map: aoTex, transparent: true, opacity: 0.50, depthWrite: false });
  const matBladeFace = lit({ map: bladeFaceMap, roughness: 0.18, metalness: 0.10, emissive: 0xffd27a, emissiveMap: bladeFaceMap, emissiveIntensity: 0.04 });
  const matAlcoveWall = lit({ map: goldAlcoveMap, roughness: 0.36, metalness: 0.44, emissive: 0xc29028, emissiveMap: goldAlcoveMap, emissiveIntensity: 0.12 });
  const matIntWall = lit({ color: 0xd8d0c2, roughness: 0.90, emissive: 0x16120d, emissiveIntensity: 0.06 });
  const matIntCeil = lit({ color: 0xe6e0d4, roughness: 0.88, emissive: 0x1e1912, emissiveIntensity: 0.12 });
  const matCeilingLed = lit({ color: 0xffffff, emissive: 0xffeed0, emissiveIntensity: 1.3 });
  const matSdWallFront = lit({ map: sdLogoWallMap, roughness: 0.44, metalness: 0.22, emissive: 0x36240a, emissiveIntensity: 0.04 });
  const matFluted = lit({ map: flutedMap, normalMap: flutedNorm, normalScale: new THREE.Vector2(1.4, 1.4), roughness: 0.68, metalness: 0.04, emissive: 0x36240e, emissiveIntensity: 0.04 });
  const matCounterLed = lit({ color: 0xffebb8, emissive: 0xffcd72, emissiveIntensity: 1.2 });
  const matOm = lit({ map: omPlaqueMap, emissive: 0xffc456, emissiveMap: omPlaqueMap, emissiveIntensity: 0.65, roughness: 0.28 });
  const matShelfSide = lit({ color: 0x9b744c, roughness: 0.72 });
  const matFloorTile = lit({ map: tileFloorMap, roughness: 0.16, metalness: 0.08 });
  const matSdEdge = lit({ color: 0x742814, roughness: 0.62 });

  reactive.signFaceMat = matSignFace;
  reactive.signSideMat = matSignSide;
  reactive.haloBackMat = matHaloBack;
  reactive.haloMeshes.push(matHaloOuter);
  reactive.spotWashMats.push(matLightWash);
  reactive.downlightMats.push(matDownlightLens);
  reactive.bladeFaceMat = matBladeFace;
  reactive.alcoveMat = matAlcoveWall;
  reactive.intWallMat = matIntWall;
  reactive.intCeilMat = matIntCeil;
  reactive.ceilingLedMat = matCeilingLed;
  reactive.sdWallMat = matSdWallFront;
  reactive.flutedMat = matFluted;
  reactive.counterLedMat = matCounterLed;
  reactive.omMat = matOm;
  reactive.sdLogoMat = matSDLogoGold;

  // Helpers to build crisp extruded text signage
  const signs = new Map();
  const makeTextMesh = (text, font, size, depth, bevelSize, posY, xAlign, xRef, track, mat, zOff) => {
    const key = [text, size, depth, bevelSize, posY, xAlign, xRef, track].join(':');
    const cached=signs.get(key);
    if (cached) return cached.clone();
    const g = new TextGeometry(text, {
      font, size, depth, curveSegments: depth > 0.03 ? 4 : 2,
      bevelEnabled: true, bevelThickness: depth > 0.03 ? 0.010 : 0.006, bevelSize, bevelSegments: 1,
    });
    g.computeBoundingBox();
    const bb = g.boundingBox;
    const tw = bb.max.x - bb.min.x, th = bb.max.y - bb.min.y;
    let dx = -bb.min.x - tw / 2 + xRef;
    if (xAlign === 'right') dx = -bb.max.x + xRef;
    g.translate(dx, -bb.min.y - th / 2 + posY, 0);
    if (track !== 1.0) g.scale(track, 1, 1);
    const m = new THREE.Mesh(g, mat);
    m.position.z = zOff;
    if (depth > 0.03) m.castShadow = true;
    signs.set(key,m);
    return m;
  };

  // =========================================================================
  // SHARED FLAGSHIP CORE, ROOF, REAR WALL (-Z), CORNER CANOPIES & STEPS
  // =========================================================================
  const R = 4.20;
  const W = 8.40;

  // Solid base foundation plinth (8.40 × 8.40 m)
  const coreBase = new THREE.Mesh(new THREE.BoxGeometry(W - 0.06, 0.68, W - 0.06), matGraniteDark);
  coreBase.position.set(0, 0.34, 0); coreBase.receiveShadow = true;
  root.add(coreBase);

  // Rear solid ACP wall (-Z back facade with gunmetal service door, vent, downspout)
  const rearGroup = new THREE.Group();
  rearGroup.name = 'Rear_Wall_Facade';
  const rearWall = new THREE.Mesh(new THREE.BoxGeometry(W, 4.40, 0.24), matAcpSide);
  rearWall.position.set(0, 2.88, -R + 0.12); rearWall.castShadow = true; rearWall.receiveShadow = true;
  rearGroup.add(rearWall);
  const rearDoorFrame = new THREE.Mesh(new THREE.BoxGeometry(1.06, 2.12, 0.06), matDarkTrim);
  rearDoorFrame.position.set(-2.20, 1.06, -R - 0.01); rearGroup.add(rearDoorFrame);
  const rearDoorLeaf = new THREE.Mesh(new THREE.BoxGeometry(0.92, 2.02, 0.07), matAcpSolid);
  rearDoorLeaf.position.set(-2.20, 1.03, -R - 0.02); rearGroup.add(rearDoorLeaf);
  const rearHandle = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.03, 0.05), matChrome);
  rearHandle.position.set(-1.86, 1.05, -R - 0.07); rearGroup.add(rearHandle);
  const rearVent = new THREE.Mesh(new THREE.BoxGeometry(0.90, 0.42, 0.05), matDarkTrim);
  rearVent.position.set(1.90, 3.20, -R - 0.01); rearGroup.add(rearVent);
  const downspout = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.042, 4.90, 12), matDarkTrim);
  downspout.position.set(4.10, 2.45, -R - 0.04); rearGroup.add(downspout);
  root.add(rearGroup);

  // Central inner structural core separating the 3 showrooms cleanly (zero cross-sight!)
  const innerCore = new THREE.Mesh(new THREE.BoxGeometry(4.0, 4.38, 4.0), matIntWall);
  innerCore.position.set(0, 2.87, -1.95);
  root.add(innerCore);

  // Watertight flat roof slab (8.36 × 8.36 m) + rear parapet
  const roofSlab = new THREE.Mesh(new THREE.BoxGeometry(W - 0.08, 0.24, W - 0.08), matRoof);
  roofSlab.position.set(0, 4.96, 0); roofSlab.receiveShadow = true;
  root.add(roofSlab);

  const parapetBack = new THREE.Mesh(new THREE.BoxGeometry(W, 0.28, 0.24), matAcpSide);
  parapetBack.position.set(0, 5.22, -R + 0.12); root.add(parapetBack);
  const copingBack = new THREE.Mesh(new THREE.BoxGeometry(W + 0.06, 0.042, 0.30), matDarkTrim);
  copingBack.position.set(0, 5.38, -R + 0.12); root.add(copingBack);

  // Seamless corner-joined upper canopy blocks at front-left (-X,+Z) & front-right (+X,+Z)
  for (const sx of [-1, 1]) {
    const cornerCanopy = new THREE.Mesh(new THREE.BoxGeometry(0.92, 1.22, 0.92), [matAcpSolid, matAcpSolid, matRoof, matAcpLower, matAcpSolid, matAcpSolid]);
    cornerCanopy.position.set(sx * (R + 0.45), 4.47, R + 0.45);
    cornerCanopy.castShadow = true; cornerCanopy.receiveShadow = true;
    root.add(cornerCanopy);
    const cornerCap = new THREE.Mesh(new THREE.BoxGeometry(0.96, 0.036, 0.96), matDarkTrim);
    cornerCap.position.set(sx * (R + 0.45), 5.098, R + 0.45); root.add(cornerCap);
  }

  // Seamless corner-wrapped 4-step masonry plinth corners at (-X,+Z) & (+X,+Z)
  for (const sx of [-1, 1]) {
    // Corner top granite landing
    const cl = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.68, 0.46), matGraniteDark);
    cl.position.set(sx * (R + 0.22), 0.34, R + 0.22); cl.receiveShadow = true;
    root.add(cl);
    // Corner stepped stone returns (3 descending solid masonry levels)
    const tiers = [
      { yTop: 0.51, off: 0.78 },
      { yTop: 0.34, off: 1.12 },
      { yTop: 0.17, off: 1.48 },
    ];
    for (const t of tiers) {
      const box = new THREE.Mesh(new THREE.BoxGeometry(t.off, t.yTop, t.off), stepBoxMats);
      box.position.set(sx * (R + t.off / 2), t.yTop / 2, R + t.off / 2);
      box.receiveShadow = true; box.castShadow = true;
      root.add(box);
    }
  }

  // Dual diagonal corner projecting round "SD" blade signs (visible from front, left, right & 3/4!)
  for (const sx of [-1, 1]) {
    const bg = new THREE.Group();
    bg.name = sx < 0 ? 'Blade_Sign_FrontLeft' : 'Blade_Sign_FrontRight';
    bg.position.set(sx * (R + 0.05), 3.04, R + 0.05);
    bg.rotation.y = sx * (Math.PI * 0.25); // projects cleanly at 45° outward!
    for (const dy of [-0.14, 0.14]) {
      const br = new THREE.Mesh(new THREE.BoxGeometry(0.042, 0.042, 0.34), matChrome);
      br.position.set(0, dy, 0.16); bg.add(br);
    }
    const drum = new THREE.Mesh(
      new THREE.CylinderGeometry(0.38, 0.38, 0.14, 40),
      lit({ color: 0xd8d6d0, roughness: 0.34, metalness: 0.28 })
    );
    drum.rotation.z = Math.PI / 2; drum.position.set(0, 0, 0.54); drum.castShadow = true;
    bg.add(drum);
    for (const side of [-1, 1]) {
      const f = new THREE.Mesh(new THREE.CircleGeometry(0.365, 40), matBladeFace);
      f.position.set(side * 0.072, 0, 0.54);
      f.rotation.y = side > 0 ? Math.PI / 2 : -Math.PI / 2;
      bg.add(f);
    }
    root.add(bg);
  }

  // =========================================================================
  // MODULAR STOREFRONT WING BUILDER (modular matching facade × 3 distinct shops!)
  // =========================================================================
  function buildWing({ name, rotY, subtitle, leftShelfTex, rightShelfTex, mannequins, centerProp }) {
    const wGroup = new THREE.Group();
    wGroup.name = name;
    // Local origin = center of facade at street level Y=0, glass at z=0, facing +z
    const inner = new THREE.Group();
    inner.position.set(0, 0, R);
    wGroup.add(inner);
    wGroup.rotation.y = rotY;

    // 1. Stone steps along this side (exact solid masonry!)
    const landing = new THREE.Mesh(new THREE.BoxGeometry(W, 0.17, 0.56), matGraniteDark);
    landing.position.set(0, 0.595, 0.16); landing.receiveShadow = true; landing.castShadow = true;
    inner.add(landing);
    const lNose = new THREE.Mesh(new THREE.BoxGeometry(W + 0.02, 0.036, 0.042), matGraniteDark);
    lNose.position.set(0, 0.663, 0.455); inner.add(lNose);

    for (const st of [
      { yTop: 0.51, zStart: 0.44, zEnd: 0.78 },
      { yTop: 0.34, zStart: 0.78, zEnd: 1.12 },
      { yTop: 0.17, zStart: 1.12, zEnd: 1.48 },
    ]) {
      const d = st.zEnd - st.zStart;
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(W, st.yTop, d + 0.04), stepBoxMats);
      mesh.position.set(0, st.yTop / 2, st.zStart + d / 2 - 0.02);
      mesh.receiveShadow = true; mesh.castShadow = true; inner.add(mesh);
      const nose = new THREE.Mesh(new THREE.BoxGeometry(W + 0.02, 0.028, 0.034), stepBoxMats);
      nose.position.set(0, st.yTop - 0.014, st.zEnd + 0.012); inner.add(nose);
    }
    const aoFront = new THREE.Mesh(new THREE.PlaneGeometry(W + 0.3, 0.44), matAO);
    aoFront.rotation.x = -Math.PI / 2; aoFront.rotation.z = Math.PI; aoFront.position.set(0, 0.004, 1.70);
    inner.add(aoFront);

    // 2. Upper overhanging canopy fascia (exact 6 panels + lower horizontal groove)
    const canopy = new THREE.Mesh(
      new THREE.BoxGeometry(W, 1.22, 0.90),
      [matAcpSolid, matAcpSolid, matRoof, matAcpLower, matAcpUpper, matAcpSolid]
    );
    canopy.position.set(0, 4.47, 0.45); canopy.castShadow = true; canopy.receiveShadow = true;
    inner.add(canopy);
    const canopyCap = new THREE.Mesh(new THREE.BoxGeometry(W + 0.04, 0.036, 0.94), matDarkTrim);
    canopyCap.position.set(0, 5.098, 0.46); inner.add(canopyCap);

    // Lower recessed fascia header + overhang AO strip
    const lowerFascia = new THREE.Mesh(
      new THREE.BoxGeometry(W, 0.78, 0.36),
      [matAcpSolid, matAcpSolid, matAcpSolid, matAcpSolid, matAcpLower, matAcpSolid]
    );
    lowerFascia.position.set(0, 3.47, 0.02); lowerFascia.castShadow = true; lowerFascia.receiveShadow = true;
    inner.add(lowerFascia);
    const aoSoffit = new THREE.Mesh(new THREE.PlaneGeometry(W, 0.32), matAO);
    aoSoffit.position.set(0, 3.70, 0.203); inner.add(aoSoffit);
    const shutterLip = new THREE.Mesh(new THREE.BoxGeometry(W - 0.12, 0.055, 0.24), matDarkTrim);
    shutterLip.position.set(0, 3.065, -0.02); inner.add(shutterLip);

    // Structural ACP pillars (left outer, center, right outer)
    for (const pl of [
      { x0: -4.20, x1: -3.24, z0: -0.22, z1: 0.20 },
      { x0: -0.26, x1: 0.37,  z0: -0.22, z1: 0.18 },
      { x0: 3.60,  x1: 4.20,  z0: -0.22, z1: 0.20 },
    ]) {
      const m = new THREE.Mesh(
        new THREE.BoxGeometry(pl.x1 - pl.x0, 2.40, pl.z1 - pl.z0),
        [matAcpPillar, matAcpPillar, matAcpSolid, matAcpSolid, matAcpPillar, matAcpSolid]
      );
      m.position.set((pl.x0 + pl.x1) / 2, 1.88, (pl.z0 + pl.z1) / 2);
      m.castShadow = true; m.receiveShadow = true; inner.add(m);
    }

    // 3. Main 3D signage ("SD GARMENTS" + wing subtitle!) + exact contour halo backlight
    inner.add(makeTextMesh('SD GARMENTS', fontMain, 0.44, 0.088, 0.008, 4.66, 'center', -0.06, 1.02, [matSignFace, matSignSide], 0.945));
    inner.add(makeTextMesh(subtitle, fontKids, 0.242, 0.068, 0.006, 4.27, 'right', 2.86, 1.0, [matSignFace, matSignSide], 0.945));
    inner.add(makeTextMesh('SD GARMENTS', fontMain, 0.44, 0.014, 0.016, 4.66, 'center', -0.06, 1.02, matHaloBack, 0.914));
    inner.add(makeTextMesh(subtitle, fontKids, 0.242, 0.014, 0.014, 4.27, 'right', 2.86, 1.0, matHaloBack, 0.916));
    inner.add(makeTextMesh('SD GARMENTS', fontMain, 0.44, 0.006, 0.036, 4.66, 'center', -0.06, 1.02, matHaloOuter, 0.905));
    inner.add(makeTextMesh(subtitle, fontKids, 0.242, 0.006, 0.030, 4.27, 'right', 2.86, 1.0, matHaloOuter, 0.905));

    // Left pillar 3D extruded gold "SD" monogram
    const sd3D = buildSDMonogram3D(0.76, 0.044, matSDLogoGold);
    sd3D.position.set(-3.72, 1.94, 0.212); inner.add(sd3D);

    // 4. 6 soffit downlights + parabolic night spotlight cones + 4 lower header spots + CCTV
    for (const lx of [-3.35, -2.01, -0.67, 0.67, 2.01, 3.35]) {
      const bezel = new THREE.Mesh(new THREE.CylinderGeometry(0.068, 0.068, 0.015, 16), matWhiteTrim);
      bezel.position.set(lx, 3.855, 0.54); inner.add(bezel);
      const lens = new THREE.Mesh(new THREE.CircleGeometry(0.052, 14), matDownlightLens);
      lens.rotation.x = Math.PI / 2; lens.position.set(lx, 3.845, 0.54); inner.add(lens);
      const wash = new THREE.Mesh(new THREE.PlaneGeometry(1.18, 0.78), matLightWash);
      wash.position.set(lx, 3.47, 0.206); inner.add(wash);
    }
    for (const lx of [-2.70, -1.72, 1.15, 2.75]) {
      const lens = new THREE.Mesh(new THREE.CircleGeometry(0.036, 12), matDownlightLens);
      lens.rotation.x = Math.PI / 2; lens.position.set(lx, 3.072, 0.06); inner.add(lens);
    }
    const camBase = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.08, 0.04), matWhiteTrim);
    camBase.position.set(-3.26, 3.05, 0.22); inner.add(camBase);
    const camBody = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.040, 0.14, 12), matWhiteTrim);
    camBody.rotation.x = Math.PI * 0.62; camBody.rotation.z = -0.35; camBody.position.set(-3.21, 3.02, 0.29); inner.add(camBody);
    const camR = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.036, 0.12, 10), matDarkTrim);
    camR.rotation.x = Math.PI * 0.65; camR.position.set(3.96, 3.24, 0.27); inner.add(camR);

    // 5. Left Gold Display Window Alcove & 3 Wing-Specific Mannequins (depth 0.76 m so zero corner collision!)
    const alcX0 = -3.24, alcX1 = -1.22, alcW = alcX1 - alcX0, alcXC = (alcX0 + alcX1) / 2;
    const alcY0 = 0.68, alcY1 = 3.08, alcH = alcY1 - alcY0;
    const alcD = 0.76, alcZFront = 0.12, alcZBack = alcZFront - alcD;

    const alcBack = new THREE.Mesh(new THREE.PlaneGeometry(alcW - 0.12, alcH - 0.12), matAlcoveWall);
    alcBack.position.set(alcXC, alcY0 + alcH / 2, alcZBack + 0.02); inner.add(alcBack);
    const alcLeft = new THREE.Mesh(new THREE.PlaneGeometry(alcD, alcH - 0.12), matAlcoveWall);
    alcLeft.rotation.y = Math.PI / 2; alcLeft.position.set(alcX0 + 0.08, alcY0 + alcH / 2, alcZFront - alcD / 2); inner.add(alcLeft);
    const alcRight = new THREE.Mesh(new THREE.PlaneGeometry(alcD, alcH - 0.12), matAlcoveWall);
    alcRight.rotation.y = -Math.PI / 2; alcRight.position.set(alcX1 - 0.08, alcY0 + alcH / 2, alcZFront - alcD / 2); inner.add(alcRight);
    const alcFloor = new THREE.Mesh(new THREE.BoxGeometry(alcW, 0.10, alcD + 0.04), matBrassFrame);
    alcFloor.position.set(alcXC, alcY0 + 0.05, alcZFront - alcD / 2); inner.add(alcFloor);
    const alcCeil = new THREE.Mesh(new THREE.BoxGeometry(alcW, 0.09, alcD + 0.04), matBrassFrame);
    alcCeil.position.set(alcXC, alcY1 - 0.045, alcZFront - alcD / 2); inner.add(alcCeil);
    for (const ax of [alcX0 + 0.045, alcX1 - 0.045]) {
      const j = new THREE.Mesh(new THREE.BoxGeometry(0.09, alcH, 0.22), matBrassFrame);
      j.position.set(ax, alcY0 + alcH / 2, alcZFront - 0.07); inner.add(j);
    }
    for (const ax of [alcXC - 0.45, alcXC + 0.45]) {
      const pck = new THREE.Mesh(new THREE.CircleGeometry(0.042, 12), matDownlightLens);
      pck.rotation.x = Math.PI / 2; pck.position.set(ax, alcY1 - 0.092, alcZFront - 0.36); inner.add(pck);
    }

    mannequins.forEach((mc) => {
      const m = buildMannequin(detail, mc);
      m.position.set(mc.x, 0.78, -0.26);
      inner.add(m);
    });

    // 6. Storefront Tempered Reflective Glass & Stainless Pull Handles
    const alcGlass = new THREE.Mesh(new THREE.PlaneGeometry(alcW - 0.18, alcH - 0.19), matGlass);
    alcGlass.position.set(alcXC, alcY0 + alcH / 2, alcZFront - 0.02); inner.add(alcGlass);
    const doorL = new THREE.Mesh(new THREE.PlaneGeometry(0.95, 2.38), matGlass);
    doorL.position.set(-0.74, 1.88, -0.02); inner.add(doorL);
    const handleL = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.56, 10), matChrome);
    handleL.position.set(-1.08, 1.72, 0.05); inner.add(handleL);
    const doorR = new THREE.Mesh(new THREE.PlaneGeometry(1.12, 2.38), matGlass);
    doorR.position.set(0.93, 1.88, -0.02); inner.add(doorR);
    const winR = new THREE.Mesh(new THREE.PlaneGeometry(2.10, 2.38), matGlass);
    winR.position.set(2.55, 1.88, -0.02); inner.add(winR);
    const seam = new THREE.Mesh(new THREE.BoxGeometry(0.012, 2.38, 0.02), matDarkTrim);
    seam.position.set(1.495, 1.88, -0.02); inner.add(seam);
    const handleR = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.58, 10), matChrome);
    handleR.position.set(1.38, 1.72, 0.05); inner.add(handleR);
    const trackL = new THREE.Mesh(new THREE.BoxGeometry(0.96, 0.036, 0.05), matDarkTrim);
    trackL.position.set(-0.74, 0.698, -0.02); inner.add(trackL);
    const trackR = new THREE.Mesh(new THREE.BoxGeometry(3.23, 0.036, 0.05), matDarkTrim);
    trackR.position.set(1.985, 0.698, -0.02); inner.add(trackR);
    for (const px of [-1.14, -0.34, 0.44, 1.42, 3.52]) {
      const clamp = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.058, 0.056), matChrome);
      clamp.position.set(px, 0.71, -0.02); inner.add(clamp);
    }

    // 7. Non-overlapping Trapezoidal Wing Interior (strictly z >= -2.15, |x| <= 4.10 + z!)
    const intFloor = new THREE.Mesh(
      new THREE.ShapeGeometry(new THREE.Shape([
        new THREE.Vector2(-3.80, -0.10), new THREE.Vector2(3.80, -0.10),
        new THREE.Vector2(2.05, 2.15),   new THREE.Vector2(-2.05, 2.15),
      ])),
      matFloorTile
    );
    intFloor.rotation.x = -Math.PI / 2; intFloor.position.set(0, 0.682, 0); intFloor.receiveShadow = true;
    inner.add(intFloor);

    // Ceiling
    const intCeil = new THREE.Mesh(
      new THREE.ShapeGeometry(new THREE.Shape([
        new THREE.Vector2(-3.80, -0.10), new THREE.Vector2(3.80, -0.10),
        new THREE.Vector2(2.05, 2.15),   new THREE.Vector2(-2.05, 2.15),
      ])),
      matIntCeil
    );
    intCeil.rotation.x = Math.PI / 2; intCeil.position.set(0, 3.06, 0);
    inner.add(intCeil);
    for (const [cx, cz] of [[-1.6, -1.0], [-0.4, -1.1], [0.8, -1.1], [2.0, -0.9]]) {
      const led = new THREE.Mesh(new THREE.CircleGeometry(0.08, 12), matCeilingLed);
      led.rotation.x = Math.PI / 2; led.position.set(cx, 3.05, cz); inner.add(led);
    }

    // 45° diagonal interior partition walls isolating all 3 shops completely (angled OUTWARD toward front corners!)
    const diagLen = Math.hypot(3.92 - 2.02, 2.15 - 0.12);
    const diagAng = Math.atan2(2.03, 1.90);
    for (const sx of [-1, 1]) {
      const dw = new THREE.Mesh(new THREE.BoxGeometry(diagLen, 2.40, 0.10), matIntWall);
      dw.position.set(sx * 2.97, 1.88, -1.14);
      dw.rotation.y = -sx * diagAng;
      inner.add(dw);
    }
    // Flat rear wall of this wing at z = -2.15 (meets diagonal walls cleanly)
    const backWall = new THREE.Mesh(new THREE.BoxGeometry(4.08, 2.40, 0.10), matIntWall);
    backWall.position.set(0, 1.88, -2.15); inner.add(backWall);

    // Interior slate column (visible left of center pillar)
    const intCol = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 2.38, 18),
      lit({ color: 0x50545a, roughness: 0.68 }));
    intCol.position.set(-0.78, 1.87, -1.42); inner.add(intCol);

    // Center-back mahogany + gold "SD" focal wall panel
    const sdWall = new THREE.Mesh(new THREE.BoxGeometry(1.22, 2.34, 0.16),
      [matSdEdge, matSdEdge, matSdEdge, matSdEdge, matSdWallFront, matSdEdge]);
    sdWall.position.set(0.62, 1.85, -1.98); inner.add(sdWall);

    // Wing-specific left & right stocked shelves (BOYS/GIRLS, SHIRTS/KURTAS, KURTIS/SAREES!)
    const mLeftShelf = lit({ map: leftShelfTex, roughness: 0.74, emissive: 0x161214, emissiveIntensity: 0.04 });
    const mRightShelf = lit({ map: rightShelfTex, roughness: 0.74, emissive: 0x161214, emissiveIntensity: 0.04 });
    reactive.shelfMats.push(mLeftShelf, mRightShelf);

    const shelfL = new THREE.Mesh(new THREE.BoxGeometry(1.66, 2.32, 0.22),
      [matShelfSide, matShelfSide, matShelfSide, matShelfSide, mLeftShelf, matShelfSide]);
    shelfL.position.set(-1.12, 1.84, -1.98); inner.add(shelfL);

    const shelfR = new THREE.Mesh(new THREE.BoxGeometry(1.50, 2.32, 0.22),
      [matShelfSide, matShelfSide, matShelfSide, matShelfSide, mRightShelf, matShelfSide]);
    shelfR.position.set(1.94, 1.84, -1.98); inner.add(shelfR);

    // Lower wooden counter beneath shelves
    const backCtr = new THREE.Mesh(new THREE.BoxGeometry(4.10, 0.66, 0.30),
      lit({ color: 0x8e5628, roughness: 0.58 }));
    backCtr.position.set(0.0, 1.01, -1.86); inner.add(backCtr);

    // Curved fluted cream-oak billing counter (tucked cleanly inside right diagonal wall!)
    const cShape = new THREE.Shape();
    cShape.moveTo(0, 0); cShape.lineTo(1.18, 0); cShape.lineTo(1.18, 0.72);
    cShape.lineTo(0.30, 0.72); cShape.quadraticCurveTo(0, 0.72, 0, 0.42); cShape.closePath();
    const ctrBody = new THREE.Mesh(new THREE.ExtrudeGeometry(cShape, { depth: 0.72, bevelEnabled: false, curveSegments: 20 }), matFluted);
    ctrBody.rotation.x = Math.PI / 2; ctrBody.position.set(1.56, 1.40, -1.04);
    const uvs = ctrBody.geometry.attributes.uv;
    if (uvs) { for (let i = 0; i < uvs.count; i++) uvs.setXY(i, uvs.getX(i) * 0.9, uvs.getY(i) * 0.9); uvs.needsUpdate = true; }
    inner.add(ctrBody);

    const ctShape = new THREE.Shape();
    ctShape.moveTo(-0.04, -0.04); ctShape.lineTo(1.22, -0.04); ctShape.lineTo(1.22, 0.76);
    ctShape.lineTo(0.30, 0.76); ctShape.quadraticCurveTo(-0.04, 0.76, -0.04, 0.42); ctShape.closePath();
    const ctrTop = new THREE.Mesh(
      new THREE.ExtrudeGeometry(ctShape, { depth: 0.22, bevelEnabled: true, bevelThickness: 0.01, bevelSize: 0.008, bevelSegments: 2, curveSegments: 20 }),
      lit({ color: 0x2c3036, roughness: 0.32, metalness: 0.24 })
    );
    ctrTop.rotation.x = Math.PI / 2; ctrTop.position.set(1.56, 1.64, -1.04); inner.add(ctrTop);
    const ledStrip = new THREE.Mesh(new THREE.BoxGeometry(0.88, 0.022, 0.026), matCounterLed);
    ledStrip.position.set(2.26, 1.402, -0.31); inner.add(ledStrip);

    // Glowing "ॐ" sunburst plaque cleanly mounted on right angled wall facing glass!
    const omG = new THREE.Group();
    omG.position.set(3.16, 2.04, -0.78); omG.rotation.y = -Math.PI * 0.28;
    const omDisc = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 0.036, 32), [matDarkTrim, matOm, matDarkTrim]);
    omDisc.rotation.x = Math.PI / 2; omG.add(omDisc);
    const omFace = new THREE.Mesh(new THREE.CircleGeometry(0.272, 32), matOm);
    omFace.position.z = 0.020; omG.add(omFace);
    inner.add(omG);

    // Branching ficus plant tucked near right glass corner
    const plant = buildBranchingFicusPlant(detail);
    plant.position.set(3.38, 0.682, -0.28); inner.add(plant);

    // Wing-specific showcase centerpiece in front of SD focal wall!
    inner.add(centerProp);

    root.add(wGroup);
  }

  // ---- Build Kids Wear Centerpiece (Front +Z) ----
  const kidsCenter = new THREE.Group();
  const s1 = buildToyScooter(detail, 0xe8e2d6, 0xd8a836); s1.position.set(0.46, 0.682, -1.06); s1.rotation.y = 0.22; kidsCenter.add(s1);
  const tc = buildToyCar(detail, 0x9e1c20); tc.position.set(0.88, 0.682, -1.36); tc.rotation.y = 0.14; kidsCenter.add(tc);
  const s2 = buildToyScooter(detail, 0xe2e8e4, 0x4ca2a6); s2.position.set(1.26, 0.682, -1.02); s2.rotation.y = -0.25; kidsCenter.add(s2);

  await yieldToPage();
  buildWing({
    name: 'Wing_Front_Kids_Wear',
    rotY: 0,
    subtitle: 'Kids Wear',
    leftShelfTex: tBoys,
    rightShelfTex: tGirls,
    mannequins: [
      { x: -2.82, height: 1.24, topMat: lit({ map: tBoyShirt, roughness: 0.84 }), bottomMat: lit({ color: 0x626656, roughness: 0.86 }), style: 'casual', pose: 0 },
      { x: -2.23, height: 1.30, topMat: lit({ color: 0xe6dac4, roughness: 0.82 }), bottomMat: lit({ map: tGirlSkirt, roughness: 0.84 }), style: 'dress', pose: 1 },
      { x: -1.66, height: 1.16, topMat: lit({ color: 0x1e2024, roughness: 0.84 }), bottomMat: lit({ color: 0x4b627e, roughness: 0.86 }), style: 'casual', pose: 0 },
    ],
    centerProp: kidsCenter,
  });

  // ---- Build Mens Wear Centerpiece (Left -X) ----
  const mensCenter = new THREE.Group();
  const menRack = buildGarmentRack(detail, [0xdfd2b4, 0x26446c, 0x7c202a], matBrassFrame, false);
  menRack.position.set(0.82, 0.682, -1.16);
  mensCenter.add(menRack);

  await yieldToPage();
  buildWing({
    name: 'Wing_Left_Mens_Wear',
    rotY: -Math.PI / 2,
    subtitle: 'Mens Wear',
    leftShelfTex: tMenShirtShelf,
    rightShelfTex: tMenKurtaShelf,
    mannequins: [
      { x: -2.82, height: 1.56, topMat: lit({ map: tMenKurtaIvory, roughness: 0.72 }), bottomMat: lit({ color: 0xe8e2d4, roughness: 0.82 }), style: 'kurta', pose: 0 },
      { x: -2.23, height: 1.62, topMat: lit({ map: tMenShirtBlue, roughness: 0.78 }), bottomMat: lit({ color: 0x2d323a, roughness: 0.84 }), style: 'men', pose: 1 },
      { x: -1.66, height: 1.54, topMat: lit({ map: tMenNehruMaroon, roughness: 0.68 }), bottomMat: lit({ color: 0xe4dccb, roughness: 0.82 }), style: 'kurta', pose: 0 },
    ],
    centerProp: mensCenter,
  });

  // ---- Build Women Wear Centerpiece (Right +X) ----
  const womenCenter = new THREE.Group();
  const womenRack = buildGarmentRack(detail, [0x9c182b, 0x16686a, 0xc28a24], matBrassFrame, true);
  womenRack.position.set(0.82, 0.682, -1.16);
  womenCenter.add(womenRack);

  await yieldToPage();
  buildWing({
    name: 'Wing_Right_Women_Wear',
    rotY: Math.PI / 2,
    subtitle: 'Women Wear',
    leftShelfTex: tWomenKurtiShelf,
    rightShelfTex: tWomenSareeShelf,
    mannequins: [
      { x: -2.82, height: 1.50, topMat: lit({ color: 0x8e1424, roughness: 0.56 }), bottomMat: lit({ map: tWomenSareeRed, roughness: 0.58 }), shawlMat: lit({ map: tWomenSareeRed, roughness: 0.52 }), style: 'saree', pose: 0 },
      { x: -2.23, height: 1.56, topMat: lit({ color: 0x145a5c, roughness: 0.52 }), bottomMat: lit({ map: tWomenLehengaTeal, roughness: 0.56 }), shawlMat: lit({ color: 0xc9a048, roughness: 0.45, metalness: 0.25 }), style: 'lehenga', pose: 1 },
      { x: -1.66, height: 1.48, topMat: lit({ map: tWomenKurtiRose, roughness: 0.68 }), bottomMat: lit({ color: 0xe8d8cc, roughness: 0.82 }), style: 'kurti', pose: 0 },
    ],
    centerProp: womenCenter,
  });

  // =========================================================================
  // ROOFTOP SOLAR PANEL ARRAY (centered atop the 8.40 × 8.40 m flagship roof)
  // =========================================================================
  const solarGroup = new THREE.Group();
  solarGroup.name = 'Rooftop_Solar_Panels';
  const matSteel = lit({ color: 0x8e949c, roughness: 0.44, metalness: 0.72 });
  const matSolarFace = lit({
    color: 0xffffff, map: solarMap, normalMap: solarNorm, normalScale: new THREE.Vector2(0.45, 0.45),
    roughness: 0.26, metalness: 0.22,
  });
  const rackW = 5.40, rackD = 2.85, tilt = 0.42;
  for (const lx of [-2.40, -0.80, 0.80, 2.40]) {
    const legBack = new THREE.Mesh(new THREE.BoxGeometry(0.065, 1.32, 0.065), matSteel);
    legBack.position.set(lx, 5.08 + 0.66, -1.25); solarGroup.add(legBack);
    const legFront = new THREE.Mesh(new THREE.BoxGeometry(0.065, 0.26, 0.065), matSteel);
    legFront.position.set(lx, 5.08 + 0.13, 1.15); solarGroup.add(legFront);
    const brace = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.055, 2.68), matSteel);
    brace.position.set(lx, 5.76, -0.05); brace.rotation.x = tilt; solarGroup.add(brace);
  }
  const panelDeck = new THREE.Mesh(new THREE.BoxGeometry(rackW, 0.06, rackD),
    [matSteel, matSteel, matSolarFace, matSteel, matSteel, matSteel]);
  panelDeck.position.set(0, 5.86, -0.05); panelDeck.rotation.x = tilt; panelDeck.castShadow = true;
  solarGroup.add(panelDeck);
  root.add(solarGroup);

  function applyMode(nextMode) {
    reactive.mode = nextMode;
    const isNight = nextMode === 'night';
    for (const m of reactive.acpMats) {
      m.color.setHex(isNight ? 0x6f7886 : 0xffffff);
      m.roughness = isNight ? 0.62 : 0.85;
    }
    for (const m of reactive.acpSolidMats) {
      m.color.setHex(isNight ? 0x262a32 : 0x3b3e42);
    }
    matLightWash.visible = matHaloOuter.visible = isNight;
    if (isNight) {
      matSignFace.color.setHex(0x281e10); matSignFace.emissive.setHex(0x221604); matSignFace.emissiveIntensity = 0.28;
      matSignSide.color.setHex(0x6e5222);
      matHaloBack.emissiveIntensity = 4.2;
      reactive.haloMeshes.forEach((m) => (m.opacity = 0.52));
      reactive.spotWashMats.forEach((m) => (m.opacity = 0.88));
      reactive.downlightMats.forEach((m) => (m.emissiveIntensity = 3.2));
      matBladeFace.emissiveIntensity = 0.68;
      matAlcoveWall.emissiveIntensity = 0.65;
      matSdWallFront.emissiveIntensity = 0.24;
      reactive.shelfMats.forEach((m) => (m.emissiveIntensity = 0.22));
      matFluted.emissiveIntensity = 0.20;
      matIntWall.emissiveIntensity = 0.24;
      matIntCeil.emissiveIntensity = 0.34;
      matOm.emissiveIntensity = 1.65;
      matCounterLed.emissiveIntensity = 2.6;
      matCeilingLed.emissiveIntensity = 2.4;
      matSDLogoGold.emissiveIntensity = 0.24;
      matGlass.opacity = 0.14;
    } else {
      matSignFace.color.setHex(0xd8bc82); matSignFace.emissive.setHex(0x423010); matSignFace.emissiveIntensity = 0.0;
      matSignSide.color.setHex(0x866b3c);
      matHaloBack.emissiveIntensity = 0.06;
      reactive.haloMeshes.forEach((m) => (m.opacity = 0.0));
      reactive.spotWashMats.forEach((m) => (m.opacity = 0.0));
      reactive.downlightMats.forEach((m) => (m.emissiveIntensity = 1.15));
      matBladeFace.emissiveIntensity = 0.04;
      matAlcoveWall.emissiveIntensity = 0.12;
      matSdWallFront.emissiveIntensity = 0.04;
      reactive.shelfMats.forEach((m) => (m.emissiveIntensity = 0.04));
      matFluted.emissiveIntensity = 0.04;
      matIntWall.emissiveIntensity = 0.06;
      matIntCeil.emissiveIntensity = 0.10;
      matOm.emissiveIntensity = 0.55;
      matCounterLed.emissiveIntensity = 1.1;
      matCeilingLed.emissiveIntensity = 0.9;
      matSDLogoGold.emissiveIntensity = 0.02;
      matGlass.opacity = 0.23;
    }
  }

  await yieldToPage();
  await batchStore(root, yieldToPage);
  applyMode(mode);

  // Material maps refine progressively. Slow details mustn't gate interaction.
  // Temporary maps retain the shader defines, so arrivals don't recompile shaders.
  const fills = new Map();
  const missing = [];
  root.traverse(({material}) => {
    if (!material) return;
    for (const key of ['map','emissiveMap','normalMap','roughnessMap']) {
      const tex=material[key];
      if (!tex || tex.image) continue;
      const rgb=key==='normalMap' ? '#8080ff' : tex===acpUpperMap || tex===acpLowerMap || tex===acpSideMap || tex===acpPillarMap ? '#424245' : '#dddddd';
      if (!fills.has(rgb)) {
        const canvas=document.createElement('canvas');
        canvas.width=canvas.height=1;
        const ctx=canvas.getContext('2d');
        ctx.fillStyle=rgb; ctx.fillRect(0,0,1,1);
        const fill=new THREE.CanvasTexture(canvas);
        fill.colorSpace=tex.colorSpace;
        fills.set(rgb,fill);
      }
      material[key]=fills.get(rgb);
      missing.push({material,key,tex});
    }
  });
  if (missing.length) {
    const restore = () => {
      for (let i=missing.length-1;i>=0;i--) {
        const {material,key,tex}=missing[i];
        if (tex.image) { material[key]=tex; missing.splice(i,1); }
      }
    };
    window.addEventListener('sd3d-tex-ready',restore);
    Promise.all(texPending).then(()=>{
      restore();
      window.removeEventListener('sd3d-tex-ready',restore);
      if (!missing.length) fills.forEach(fill=>fill.dispose());
    });
  }
  return { root, solarGroup, applyMode, reactive, fontMain };
}
