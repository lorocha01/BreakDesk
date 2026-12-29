import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import gsap from 'gsap';
import { renderer, W, H } from './engine.js';

export { THREE, gsap, RoundedBoxGeometry };
export const C = { carmine: '#DB143C', black: '#0B0B0C', white: '#F1F1F3', ink: '#0D0D0D', green: '#1FA971', graphite: '#1B1B1E', pearl: '#D9D9DE' };
export const V = (x, y, z) => new THREE.Vector3(x, y, z);
export const col = (h) => new THREE.Color(h);

// ---------- cena de estúdio ----------
/** Fundo infinito + luz principal + domo + reflexos de softbox, tudo na cor da cena. */
export function studio({ color, fov = 28, key = 1.7, dome = 1.5, env = 0.55, keyPos = [-5, 9, 7], size = 1.8, target = [0, 1, 0], range = 9, wallZ = -7, floor = true, keyColor = '#fff', panel = 5, rough = 0.62, floorEnv = 0.12, flood = 0.3, catcher = true }) {
  const scene = new THREE.Scene();
  const c = col(color);
  scene.background = c.clone();
  const camera = new THREE.PerspectiveCamera(fov, W / H, 0.1, 200);
  scene.add(camera);
  if (floor) {
    const L = 60, R = 5, g = new THREE.PlaneGeometry(90, L, 1, 90), p = g.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const s = p.getY(i) + L / 2, f = 26;
      let y, z;
      if (s < f) { y = 0; z = wallZ + R + f - s; }
      else if (s < f + (R * Math.PI) / 2) { const a = (s - f) / R; y = R - R * Math.cos(a); z = wallZ + R - R * Math.sin(a); }
      else { y = R + (s - f - (R * Math.PI) / 2); z = wallZ; }
      p.setXYZ(i, p.getX(i), y, z);
    }
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: c, roughness: rough, side: THREE.DoubleSide, depthWrite: false, emissive: c, emissiveIntensity: flood }));
    m.renderOrder = -10; m.receiveShadow = catcher; // sem depth: o texto pode ficar entre os objetos e a parede
    scene.add(m);
    scene.userData.floor = m;
  }
  const mk = (I, sz, r) => {
    const l = new THREE.DirectionalLight(keyColor, I);
    l.castShadow = true;
    l.shadow.mapSize.set(sz, sz);
    Object.assign(l.shadow.camera, { left: -r, right: r, top: r, bottom: -r, near: 0.5, far: 60 });
    l.shadow.bias = -0.0006; l.shadow.normalBias = 0.03; l.shadow.radius = 5;
    scene.add(l, l.target);
    return l;
  };
  const K = mk(key, 2048, range);
  K.userData = { pos: V(...keyPos).add(V(...target)), size, target: V(...target) };
  const D = mk(dome, 1024, range);
  D.color.set('#fff');
  D.userData = { target: V(...target), dist: 22 };
  scene.environment = envMap(c, panel);
  if (scene.userData.floor) { const f = scene.userData.floor.material; f.envMap = scene.environment; f.envMapIntensity = floorEnv; }
  scene.environmentIntensity = env;
  return { scene, camera, key: K, dome: D };
}

function envMap(c, panel) {
  const s = new THREE.Scene();
  s.background = c.clone().multiplyScalar(0.4);
  const add = (x, y, z, w, h, i) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(i, i, i), side: THREE.DoubleSide }));
    m.position.set(x, y, z); m.lookAt(0, 0, 0); s.add(m);
  };
  add(-6, 6, 3, 5, 5, panel * 1.6); add(7, 3, 1, 2, 8, panel); add(0, 9, -3, 9, 2, panel); add(2, 2, 9, 7, 1.2, panel * 0.7);
  const g = new THREE.PMREMGenerator(renderer);
  const t = g.fromScene(s, 0.02).texture;
  g.dispose();
  return t;
}

export const mat = (color, o = {}) => new THREE.MeshPhysicalMaterial({ color: col(color), roughness: 0.32, clearcoat: 0.55, clearcoatRoughness: 0.18, ...o });
export const gloss = (c = C.black) => mat(c, { roughness: 0.16, clearcoat: 0.8, clearcoatRoughness: 0.08, specularIntensity: 0.4 });
export const shadow = (o, cast = true, recv = true) => { o.traverse((m) => { if (m.isMesh) { m.castShadow = cast; m.receiveShadow = recv; } }); return o; };
export const box = (w, h, d, r, m, seg = 4) => shadow(new THREE.Mesh(new RoundedBoxGeometry(w, h, d, seg, r), m));

// ---------- câmera ----------
export function rig(camera, s) {
  const st = { x: 0, y: 2, z: 10, tx: 0, ty: 1, tz: 0, roll: 0, shake: 0, fov: camera.fov, ...s };
  const apply = (t = 0) => {
    const k = st.shake;
    camera.position.set(st.x + Math.sin(t * 71) * k, st.y + Math.sin(t * 93 + 1) * k, st.z);
    camera.up.set(Math.sin(st.roll), Math.cos(st.roll), 0);
    camera.lookAt(st.tx + Math.sin(t * 83) * k * 0.6, st.ty + Math.cos(t * 77) * k * 0.6, st.tz);
    if (camera.fov !== st.fov) { camera.fov = st.fov; }
  };
  return { st, apply };
}

// ---------- texturas ----------
export function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return [c, c.getContext('2d')];
}
export function tex(c, aniso = 8) {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = aniso; t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter;
  return t;
}
export const img = (u) => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = u; });
export function rr(g, x, y, w, h, r) { g.beginPath(); g.roundRect(x, y, w, h, r); }
/** Plano com textura não iluminada (tela, decalque). */
export function decal(c, w, h, o = {}) {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: c.isTexture ? c : tex(c), transparent: true, depthWrite: false, ...o }));
  return m;
}

// ---------- tipografia ----------
const FONT = 'SG';
/**
 * Texto em pixels de tela (1080×1920), preso à câmera a uma distância D: objetos mais
 * próximos que D passam na frente. Cada palavra sobe de trás da própria linha de base.
 */
export function text(camera, lines, { size = 170, weight = 700, color = '#fff', x = 540, y = 400, D = 14, lh = 0.98, track = -0.055, align = 'center' } = {}) {
  const grp = new THREE.Group(), words = [], c3 = col(color);
  const k = (2 * D * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / H;
  grp.position.z = -D; grp.scale.setScalar(k);
  camera.add(grp);
  const [, mg] = canvas(8, 8);
  lines.forEach((line, li) => {
    const f = `${weight} ${size}px ${FONT}`;
    mg.font = f; mg.letterSpacing = `${size * track}px`;
    const sp = mg.measureText(' ').width, ws = line.split(' ').map((w) => ({ w, l: mg.measureText(w).width }));
    const total = ws.reduce((a, b) => a + b.l, 0) + sp * (ws.length - 1);
    let cx = align === 'center' ? x - total / 2 : x;
    for (const { w, l } of ws) {
      const pad = size * 0.12, cw = Math.ceil(l + pad * 2), ch = Math.ceil(size * 1.34);
      const [cv, g] = canvas(cw, ch);
      g.font = f; g.letterSpacing = `${size * track}px`; g.fillStyle = '#fff'; g.textBaseline = 'alphabetic';
      g.fillText(w, pad, size * 1.02);
      const m = new THREE.Mesh(new THREE.PlaneGeometry(cw, ch), new THREE.ShaderMaterial({
        uniforms: { map: { value: tex(cv, 1) }, c: { value: c3 }, y: { value: 1.05 }, o: { value: 1 } },
        vertexShader: 'varying vec2 v;void main(){v=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
        fragmentShader: 'varying vec2 v;uniform sampler2D map;uniform vec3 c;uniform float y,o;void main(){vec2 p=v+vec2(0.,y);if(p.y<0.||p.y>1.)discard;float a=texture2D(map,p).a*o;if(a<.004)discard;gl_FragColor=vec4(c,a);}',
        transparent: true, depthWrite: false,
      }));
      m.position.set(cx + l / 2 - W / 2, H / 2 - (y + li * size * lh) + size * 0.35, 0);
      m.renderOrder = 5;
      grp.add(m);
      words.push(m.material.uniforms);
      cx += l + sp;
    }
  });
  const ys = words.map((u) => u.y);
  return {
    grp, words,
    in: (tl, at, o = {}) => tl.fromTo(ys, { value: 1.05 }, { value: 0, duration: 0.55, ease: 'expo.out', stagger: 0.07, ...o }, at),
    out: (tl, at, o = {}) => tl.fromTo(ys, { value: 0 }, { value: -1.05, duration: 0.32, ease: 'power3.in', stagger: 0.03, immediateRender: false, ...o }, at),
  };
}

// ---------- objetos ----------
/**
 * A seta da marca: fita com cantos vivos e chanfro que cresce de 0 a 1 ao longo da
 * polilinha (no plano XY do grupo), com a ponta virando junto.
 */
export function arrow(points, { w = 0.16, d = 0.16, head = 0.62, m = mat(C.carmine, { roughness: 0.3 }) } = {}) {
  const c = Math.min(w, d) * 0.28, P = points.map(([x, y]) => new THREE.Vector2(x, y));
  const prof = [[w - c, d], [w, d - c], [w, -d + c], [w - c, -d], [-w + c, -d], [-w, -d + c], [-w, d - c], [-w + c, d]], K = prof.length;
  const len = [0];
  for (let i = 1; i < P.length; i++) len.push(len[i - 1] + P[i].distanceTo(P[i - 1]));
  const total = len.at(-1);
  const at = (L) => {
    L = Math.max(0, Math.min(total, L));
    let i = 1;
    while (i < P.length - 1 && len[i] < L) i++;
    return P[i - 1].clone().lerp(P[i], (L - len[i - 1]) / (len[i] - len[i - 1]));
  };
  const nmax = P.length + 1, geo = new THREE.BufferGeometry(), pos = new Float32Array(nmax * K * 3), idx = [];
  for (let i = 0; i < nmax - 1; i++) for (let k = 0; k < K; k++) { const a = i * K + k, b = i * K + ((k + 1) % K); idx.push(a, a + K, b, b, a + K, b + K); }
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setIndex(idx);
  m.flatShading = true; m.side = THREE.DoubleSide;
  const body = shadow(new THREE.Mesh(geo, m)); body.frustumCulled = false;
  const cap = shadow(new THREE.Mesh(new THREE.ShapeGeometry(new THREE.Shape(prof.map(([x, y]) => new THREE.Vector2(x, y)))), m));
  const sh = new THREE.Shape([new THREE.Vector2(-0.06, head * 0.62), new THREE.Vector2(head, 0), new THREE.Vector2(-0.06, -head * 0.62)]);
  const hg = new THREE.ExtrudeGeometry(sh, { depth: d * 2 - 0.06, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 1 });
  hg.translate(0, 0, -d + 0.03);
  const tip = shadow(new THREE.Mesh(hg, m));
  const grp = new THREE.Group(); grp.add(body, tip, cap);
  const st = { p: 0, a: 0 };
  const set = (p, a = 0) => {
    st.p = p; st.a = a;
    const L1 = p * total, L0 = Math.min(a * total, L1 - 0.01);
    grp.visible = p > 0.002 && L1 - L0 > 0.02;
    if (!grp.visible) return;
    const pts = [at(L0)];
    for (let i = 1; i < P.length - 1; i++) if (len[i] > L0 + 1e-3 && len[i] < L1 - 1e-3) pts.push(P[i]);
    pts.push(at(L1));
    const n = pts.length, dir = [];
    for (let i = 0; i < n - 1; i++) dir.push(pts[i + 1].clone().sub(pts[i]).normalize());
    for (let i = 0; i < nmax; i++) {
      const j = Math.min(i, n - 1), d0 = dir[Math.max(0, j - 1)], d1 = dir[Math.min(n - 2, j)];
      let mx = -(d0.y + d1.y), my = d0.x + d1.x; const l = Math.hypot(mx, my) || 1; mx /= l; my /= l;
      const s = 1 / Math.max(0.45, mx * -d1.y + my * d1.x);
      for (let k = 0; k < K; k++) { const o = (i * K + k) * 3; pos[o] = pts[j].x + mx * s * prof[k][0]; pos[o + 1] = pts[j].y + my * s * prof[k][0]; pos[o + 2] = prof[k][1]; }
    }
    geo.attributes.position.needsUpdate = true;
    const e = pts[n - 1], b = at(L1 - 0.3), r = L1 < 0.31 ? dir[n - 2] : e.clone().sub(b);
    tip.position.set(e.x, e.y, 0); tip.rotation.z = Math.atan2(r.y, r.x);
    cap.position.set(pts[0].x, pts[0].y, 0); cap.rotation.set(0, Math.PI / 2, 0); cap.visible = false;
  };
  set(0);
  return { grp, set, at: (p) => at(p * total), st, m };
}
/** A polilinha da logo da Breakup (px do PNG 585×377), centrada e em unidades de cena. */
export const LOGO = { w: 585, h: 377, line: [[10, 365], [160, 208], [222, 290], [360, 132], [405, 190], [535, 52]], bars: [98, 186, 274.5, 363, 451], bw: 62, top: 41, bottom: 376 };
export const logoXY = (x, y, s) => [(x - LOGO.w / 2) * s, (LOGO.h / 2 - y) * s];

const SHELL = '#D9D9DE';
export function laptop(screenTex, { shell = SHELL } = {}) {
  const g = new THREE.Group(), sh = mat(shell, { roughness: 0.38, clearcoat: 0.35 }), dark = mat('#161618', { roughness: 0.5, clearcoat: 0.2 });
  const base = box(3.3, 0.15, 2.25, 0.07, sh); base.position.y = 0.075; g.add(base);
  const well = box(2.9, 0.02, 1.08, 0.01, mat(shell, { roughness: 0.75, clearcoat: 0 }), 2); well.position.set(0, 0.146, -0.3); g.add(well);
  const kg = new RoundedBoxGeometry(0.2, 0.05, 0.175, 2, 0.02), n = 13 * 4 + 7, keys = new THREE.InstancedMesh(kg, dark, n), M = new THREE.Matrix4();
  let i = 0;
  for (let r = 0; r < 4; r++) for (let c = 0; c < 13; c++) keys.setMatrixAt(i++, M.makeTranslation(-1.32 + c * 0.22, 0.17, -0.71 + r * 0.205));
  const last = [-1.32, -1.1, -0.88, 0, 0.88, 1.1, 1.32];
  for (const x of last) { M.makeScale(x === 0 ? 7.2 : 1, 1, 1); M.setPosition(x, 0.17, 0.11); keys.setMatrixAt(i++, M); }
  keys.castShadow = keys.receiveShadow = true; g.add(keys);
  const pad = box(1.1, 0.014, 0.62, 0.006, mat(shell, { roughness: 0.4 }), 2); pad.position.set(0, 0.15, 0.68); g.add(pad);
  const lid = new THREE.Group(); lid.position.set(0, 0.13, -1.1); g.add(lid);
  const back = box(3.3, 2.16, 0.09, 0.044, sh); back.position.set(0, 1.09, -0.02); lid.add(back);
  const bez = box(3.18, 2.05, 0.02, 0.01, mat('#08080A', { roughness: 0.25 }), 2); bez.position.set(0, 1.09, 0.032); lid.add(bez);
  const scr = new THREE.Mesh(new THREE.PlaneGeometry(3.04, 1.9), new THREE.MeshBasicMaterial({ map: screenTex })); scr.position.set(0, 1.1, 0.046); lid.add(scr);
  lid.rotation.x = -0.32;
  return { grp: g, lid, scr, base };
}
export function monitor(screenTex, { shell = SHELL } = {}) {
  const g = new THREE.Group(), sh = mat(shell, { roughness: 0.38, clearcoat: 0.35 });
  const foot = box(1.7, 0.1, 1.1, 0.05, sh); foot.position.set(0, 0.05, -0.1); g.add(foot);
  const neck = box(0.36, 1.3, 0.14, 0.06, sh); neck.position.set(0, 0.7, -0.3); g.add(neck);
  const head = new THREE.Group(); head.position.set(0, 2.25, 0); g.add(head);
  head.add(box(4.5, 2.66, 0.2, 0.09, sh));
  const bez = box(4.36, 2.52, 0.02, 0.01, mat('#08080A', { roughness: 0.25 }), 2); bez.position.z = 0.1; head.add(bez);
  const scr = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 2.3625), new THREE.MeshBasicMaterial({ map: screenTex })); scr.position.z = 0.115; head.add(scr);
  return { grp: g, head, scr };
}

const CUR = [[0, 0], [0, 34], [9, 26], [16, 40], [22, 37], [15, 23], [26, 23]];
export function cursor3D(s = 1) {
  const sh = new THREE.Shape(CUR.map(([x, y]) => new THREE.Vector2(x * 0.02, -y * 0.02)));
  const mk = (d, b, m) => new THREE.Mesh(new THREE.ExtrudeGeometry(sh, { depth: d, bevelEnabled: true, bevelThickness: 0.03, bevelSize: b, bevelSegments: 4, curveSegments: 4 }), m);
  const g = new THREE.Group();
  const o = mk(0.06, 0.07, mat('#0B0B0C', { roughness: 0.3 })), i = mk(0.06, 0.02, mat('#ffffff', { roughness: 0.25 }));
  i.position.z = 0.05;
  g.add(o, i); shadow(g); g.scale.setScalar(s);
  return g;
}

// ---------- telas ----------
/** Desktop fictício do computador remoto: a impressora da recepção, do erro ao conserto. */
export function desktop(g, { fix = 0, cx = 1500, cy = 900, press = 0, cursor = true, alert = 0 } = {}) {
  const bg = g.createLinearGradient(0, 0, 1920, 1080);
  bg.addColorStop(0, '#232a38'); bg.addColorStop(0.55, '#46536b'); bg.addColorStop(1, '#8b98ad');
  g.fillStyle = bg; g.fillRect(0, 0, 1920, 1080);
  g.globalAlpha = 0.12; g.fillStyle = '#fff'; g.beginPath(); g.arc(1560, 220, 420, 0, 7); g.fill(); g.beginPath(); g.arc(240, 980, 330, 0, 7); g.fill(); g.globalAlpha = 1;
  const X = 300, Y = 120, w = 1320, h = 790;
  g.save(); g.shadowColor = 'rgba(0,0,0,.4)'; g.shadowBlur = 50; g.shadowOffsetY = 18; g.fillStyle = '#fff'; rr(g, X, Y, w, h, 18); g.fill(); g.restore();
  g.fillStyle = '#15161a'; g.font = '700 50px Inter'; g.fillText('Impressoras e scanners', X + 60, Y + 105);
  const row = (y, name, sub, colr, on) => {
    g.fillStyle = on ? '#f1f1f4' : '#fafafb'; rr(g, X + 50, y, w - 100, 150, 16); g.fill();
    g.fillStyle = '#c9cad1'; rr(g, X + 80, y + 35, 80, 80, 16); g.fill();
    g.fillStyle = '#55565e'; rr(g, X + 96, y + 66, 48, 28, 5); g.fill(); g.fillRect(X + 104, y + 52, 32, 12); g.fillStyle = '#fff'; g.fillRect(X + 106, y + 80, 28, 18);
    g.fillStyle = '#15161a'; g.font = '600 38px Inter'; g.fillText(name, X + 195, y + 67);
    g.fillStyle = colr; g.beginPath(); g.arc(X + 206, y + 104, 9, 0, 7); g.fill(); g.font = '600 31px Inter'; g.fillText(sub, X + 226, y + 115);
  };
  const done = fix >= 1, busy = fix > 0 && !done;
  row(Y + 160, 'Recepção', done ? 'Pronta para imprimir' : busy ? 'Instalando driver…' : 'Impressora offline', done ? '#17925f' : busy ? '#8a6200' : '#d11f2f', true);
  row(Y + 330, 'Financeiro', 'Pronta para imprimir', '#17925f', false);
  row(Y + 500, 'Digitalizar para PDF', 'Pronto', '#17925f', false);
  if (!done) {
    const bx = X + w - 420, by = Y + 194;
    if (busy) { g.fillStyle = '#d9dae0'; rr(g, bx, by + 32, 330, 18, 9); g.fill(); g.fillStyle = '#15161a'; rr(g, bx, by + 32, Math.max(18, 330 * fix), 18, 9); g.fill(); }
    else { g.fillStyle = '#15161a'; rr(g, bx, by, 330, 82, 14); g.fill(); g.fillStyle = '#fff'; g.font = '600 33px Inter'; g.textAlign = 'center'; g.fillText('Instalar driver', bx + 165, by + 53); g.textAlign = 'left'; }
  } else {
    g.fillStyle = '#17925f'; g.beginPath(); g.arc(X + w - 130, Y + 235, 40, 0, 7); g.fill();
    g.strokeStyle = '#fff'; g.lineWidth = 10; g.lineCap = g.lineJoin = 'round'; g.beginPath(); g.moveTo(X + w - 149, Y + 236); g.lineTo(X + w - 135, Y + 250); g.lineTo(X + w - 111, Y + 221); g.stroke();
  }
  g.fillStyle = 'rgba(16,17,21,.86)'; g.fillRect(0, 1010, 1920, 70);
  for (let i = 0; i < 6; i++) { g.fillStyle = i === 1 ? '#fff' : 'rgba(255,255,255,.45)'; rr(g, 760 + i * 68, 1024, 42, 42, 9); g.fill(); }
  g.fillStyle = '#fff'; g.font = '500 26px Inter'; g.fillText('14:32', 1810, 1055);
  if (alert > 0) {
    g.fillStyle = `rgba(8,8,10,${0.6 * alert})`; g.fillRect(0, 0, 1920, 1080);
    const s = 0.8 + 0.2 * alert; g.save(); g.translate(960, 520); g.scale(s, s); g.globalAlpha = Math.min(1, alert * 1.5);
    g.shadowColor = 'rgba(0,0,0,.5)'; g.shadowBlur = 70; g.fillStyle = '#fff'; rr(g, -640, -290, 1280, 580, 32); g.fill(); g.shadowBlur = 0;
    g.fillStyle = '#d11f2f'; g.beginPath(); g.arc(-470, -110, 86, 0, 7); g.fill(); g.strokeStyle = '#fff'; g.lineWidth = 22; g.lineCap = 'round'; g.beginPath(); g.moveTo(-502, -142); g.lineTo(-438, -78); g.moveTo(-438, -142); g.lineTo(-502, -78); g.stroke();
    g.fillStyle = '#15161a'; g.font = '700 82px Inter'; g.fillText('A impressora', -340, -120); g.fillText('não responde', -340, -24);
    g.fillStyle = '#ececef'; rr(g, 170, 130, 410, 110, 18); g.fill(); g.fillStyle = '#15161a'; g.font = '600 46px Inter'; g.textAlign = 'center'; g.fillText('Tentar de novo', 375, 201); g.textAlign = 'left'; g.restore();
  }
  if (press > 0 && press < 1) { g.strokeStyle = `rgba(219,20,60,${1 - press})`; g.lineWidth = 12; g.beginPath(); g.arc(cx, cy, 24 + press * 90, 0, 7); g.stroke(); }
  if (cursor) {
    g.save(); g.translate(cx, cy); g.scale(2.5, 2.5); g.beginPath(); CUR.forEach(([a, b], i) => (i ? g.lineTo(a, b) : g.moveTo(a, b))); g.closePath();
    g.shadowColor = 'rgba(0,0,0,.45)'; g.shadowBlur = 8; g.fillStyle = '#fff'; g.fill(); g.shadowBlur = 0; g.lineWidth = 2; g.strokeStyle = '#000'; g.lineJoin = 'round'; g.stroke(); g.restore();
  }
}
/** Par de telas sincronizadas: a sessão no notebook (barra real do app) e o desktop no PC. */
export function screens(bar) {
  const [cd, gd] = canvas(1920, 1080), [cs, gs] = canvas(1920, 1200), td = tex(cd), ts = tex(cs);
  const draw = (s) => {
    desktop(gd, s); td.needsUpdate = true;
    if (bar) { gs.fillStyle = '#030303'; gs.fillRect(0, 0, 1920, 1200); gs.drawImage(bar, 0, 0, 1920, 87); gs.drawImage(cd, 0, 0, 1920, 1080, 6, 104, 1908, 1073); ts.needsUpdate = true; }
  };
  draw({});
  return { td, ts, draw };
}
/** Recorta os cantos de uma captura e devolve textura. */
export function rounded(im, r, W0 = im.width, H0 = im.height) {
  const [c, g] = canvas(W0, H0); rr(g, 1, 1, W0 - 2, H0 - 2, r); g.clip(); g.drawImage(im, 0, 0, W0, H0); return tex(c);
}
