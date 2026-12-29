import {
  THREE, gsap, C, V, col, studio, mat, gloss, box, shadow, rig, canvas, tex, img, rr, rounded, decal, text,
  arrow, laptop, monitor, cursor3D, screens, LOGO, logoXY,
} from './lib.js';
import { renderer } from './engine.js';

const TAU = Math.PI * 2;
const lin = (t, a, b) => Math.max(0, Math.min(1, (t - a) / (b - a)));
const smooth = (x) => x * x * (3 - 2 * x);

/** Cena = estúdio + timeline GSAP pausada (tempo local) + atualização por sub-frame. */
function scene(start, end, opts, make) {
  const S = studio(opts), tl = gsap.timeline({ paused: true });
  const s = { start, end, ...S, tl, vignette: opts.vignette, glow: opts.glow };
  s.rig = rig(S.camera, opts.cam);
  const ext = make(s, tl, s.rig.st) || {};
  s.seek = (t) => { tl.time(Math.max(0, t)); ext.sub?.(t); s.rig.apply(t); };
  if (ext.frame) s.frame = (T) => ext.frame(T - start);
  if (ext.prepare) s.prepare = (T) => (T >= start - 0.7 && T < end ? ext.prepare(T - start) : null);
  tl.to({}, { duration: 0.001 }, end - start + 0.2);
  return s;
}
/** Placa de cantos arredondados com chanfro, para as peças da UI. */
function slab(w, h, r, d, m) {
  const s = new THREE.Shape(), x = -w / 2, y = -h / 2;
  s.moveTo(x + r, y); s.lineTo(x + w - r, y); s.absarc(x + w - r, y + r, r, -Math.PI / 2, 0); s.lineTo(x + w, y + h - r); s.absarc(x + w - r, y + h - r, r, 0, Math.PI / 2);
  s.lineTo(x + r, y + h); s.absarc(x + r, y + h - r, r, Math.PI / 2, Math.PI); s.lineTo(x, y + r); s.absarc(x + r, y + r, r, Math.PI, Math.PI * 1.5);
  const b = Math.min(0.025, d / 4), g = new THREE.ExtrudeGeometry(s, { depth: d - b * 2, bevelEnabled: true, bevelThickness: b, bevelSize: b, bevelOffset: -b, bevelSegments: 3, curveSegments: 10 });
  g.translate(0, 0, b - d);
  return shadow(new THREE.Mesh(g, m)); // face frontal em z=0
}
const label = (w, h, draw) => { const [c, g] = canvas(w, h); draw(g); return tex(c); };
const press = (tl, o, at, depth = 0.1) => { tl.to(o.position, { z: `-=${depth}`, duration: 0.08, ease: 'power2.in' }, at - 0.06); tl.to(o.position, { z: `+=${depth}`, duration: 0.35, ease: 'back.out(2.5)' }, at + 0.05); };

export async function build() {
  await document.fonts.load('700 40px SG', 'Aç');
  await document.fonts.ready;
  const I = {};
  await Promise.all(['bar', 'request', 'btn-aceitar', 'btn-recusar', 'perm-1', 'perm-1-off', 'perm-2', 'perm-2-off', 'perm-3', 'perm-3-off', 'logo', 'home'].map(async (n) => { I[n] = await img(`ui/${n}.png`); }));
  const L = [];

  // 0–2 · O problema tá lá. ------------------------------------------------------------
  L.push(scene(0, 2, { color: C.black, flood: 0, key: 2.6, dome: 0.9, env: 0.7, keyPos: [-6, 9, 5], target: [0, 1.6, 0], vignette: 0.35, cam: { x: 1.6, y: 2.3, z: 21, ty: 2.75 } }, (s, tl, cam) => {
    const sc = screens(), m = monitor(sc.td);
    m.grp.rotation.y = -0.28; m.grp.position.y = 0; s.scene.add(m.grp);
    const glow = new THREE.PointLight('#ff2a4d', 0, 9, 1.6); glow.position.set(0.3, 2.2, 2); s.scene.add(glow);
    const t = text(s.camera, ['O problema', 'tá lá.'], { size: 184, y: 470, D: 24 });
    t.in(tl, 0, { duration: 0.4, stagger: 0.12 });
    tl.to(cam, { z: 14.5, x: 0.3, y: 2.1, ty: 2.6, duration: 2, ease: 'power2.out' }, 0);
    tl.to(cam, { shake: 0.05, duration: 0.02 }, 0.5).to(cam, { shake: 0, duration: 0.35 }, 0.52);
    tl.fromTo(m.head.rotation, { x: 0 }, { x: 0.05, duration: 0.08, yoyo: true, repeat: 1 }, 0.5);
    tl.to(glow, { intensity: 38, duration: 0.08 }, 0.5).to(glow, { intensity: 9, duration: 0.6 }, 0.6).to(glow, { intensity: 38, duration: 0.06 }, 1.0).to(glow, { intensity: 9, duration: 0.6 }, 1.08).to(glow, { intensity: 38, duration: 0.06 }, 1.5);
    return { frame: (u) => sc.draw({ alert: gsap.parseEase('back.out(2)')(lin(u, 0.45, 0.75)), cx: 1330 + 60 * Math.sin(u * 9), cy: 690 }) };
  }));

  // 2–4 · Você tá aqui. ----------------------------------------------------------------
  L.push(scene(2, 4, { color: C.white, key: 1.45, dome: 1.3, flood: 0.42, cam: { x: -2.2, y: 3.4, z: 15.5, ty: 1.9 } }, (s, tl, cam) => {
    const home = tex(I.home), l = laptop(home, { shell: '#26262A' });
    s.scene.add(l.grp);
    l.grp.rotation.y = 0.45;
    tl.fromTo(l.lid.rotation, { x: 1.35 }, { x: -0.3, duration: 0.8, ease: 'back.out(1.3)' }, 0);
    tl.fromTo(l.grp.position, { y: 2.4 }, { y: 0, duration: 0.42, ease: 'bounce.out' }, 0);
    tl.to(l.grp.rotation, { y: -0.22, duration: 2, ease: 'power2.out' }, 0);
    tl.to(cam, { x: 0.3, y: 2.7, z: 13.6, ty: 2.2, duration: 2, ease: 'power2.out' }, 0);
    text(s.camera, ['Você tá', 'aqui.'], { size: 230, y: 480, D: 22, color: C.ink }).in(tl, 0.12, { stagger: 0.1 });
  }));

  // 4–6 · No meio, distância. ----------------------------------------------------------
  L.push(scene(4, 6, { color: C.carmine, key: 1.9, dome: 1.3, cam: { x: -1.2, y: 1.5, z: 19, ty: 3.3 }, range: 10 }, (s, tl, cam) => {
    const sc = screens(), m = monitor(sc.td); m.grp.position.set(0.2, 0, -6.2); s.scene.add(m.grp);
    sc.draw({ alert: 1, cx: 1330, cy: 690 });
    [4, 4.5, 5, 5.25, 5.5].forEach((T, i) => {
      const x = [0, -1.5, 1.5, -0.75, 0.75][i] * 1.02, p = box(0.62, 4.4, 0.62, 0.05, gloss());
      s.scene.add(p); p.position.set(x, 9, 0);
      tl.fromTo(p.position, { y: i ? 13 : 5.5 }, { y: 2.2, duration: i ? 0.2 : 0.08, ease: 'power2.in' }, i ? T - 4 - 0.2 : 0);
      tl.fromTo(p.scale, { y: 1 }, { y: 0.94, duration: 0.05, yoyo: true, repeat: 1, immediateRender: false }, T - 4 + (i ? 0 : 0.08));
      tl.fromTo(cam, { shake: 0.11 }, { shake: 0, duration: 0.2, immediateRender: false }, T - 4 + (i ? 0 : 0.08));
    });
    tl.to(cam, { x: 0.6, y: 1.1, z: 16.2, duration: 2, ease: 'sine.inOut' }, 0);
    text(s.camera, ['No meio,', 'distância.'], { size: 200, y: 420, D: 30 }).in(tl, 0.1, { stagger: 0.45 });
  }));

  // 6–9 · A seta quebra tudo (quadros do Blender) --------------------------------------
  L.push(scene(6, 9, { color: C.carmine, floor: false, vignette: 0.05, glow: 0.3 }, (s, tl) => {
    const [c, g] = canvas(1080, 1920), t = tex(c, 1); t.generateMipmaps = false; t.minFilter = THREE.LinearFilter;
    g.fillStyle = C.carmine; g.fillRect(0, 0, 1080, 1920);
    const D = 40, h = 2 * D * Math.tan(THREE.MathUtils.degToRad(14)), p = new THREE.Mesh(new THREE.PlaneGeometry((h * 9) / 16, h), new THREE.MeshBasicMaterial({ map: t, depthWrite: false }));
    p.position.z = -D; s.camera.add(p);
    const a = text(s.camera, ['BreakDesk'], { size: 214, y: 500, D: 20 }), b = text(s.camera, ['Quebra a distância.'], { size: 92, y: 640, D: 20, track: -0.035 });
    a.in(tl, 0.95, { duration: 0.6 }); b.in(tl, 1.5, { stagger: 0.08 });
    return { prepare: async (u) => { const f = Math.max(0, Math.min(89, Math.round(u * 30))); try { g.drawImage(await img(`out/smash/${String(f).padStart(3, '0')}.jpg`), 0, 0, 1080, 1920); t.needsUpdate = true; } catch { /* ainda não renderizado */ } } };
  }));

  // 9–14 · 9 dígitos e uma senha. ------------------------------------------------------
  const s4 = scene(9, 14, { color: C.white, key: 1.45, dome: 1.3, flood: 0.42, catcher: false, target: [0, 2, 0], cam: { x: 0, y: 3.2, z: 17.5, ty: 3.35 } }, (s, tl, cam) => {
    const black = gloss();
    const dg = [...'0123456789'].map((d) => label(256, 256, (g) => { g.fillStyle = '#fff'; g.font = '700 210px SG'; g.textAlign = 'center'; g.fillText(d, 128, 203); }));
    const all = new THREE.Group(); s.scene.add(all);
    [...'371660977'].forEach((d, i) => {
      const r = Math.floor(i / 3), c = i % 3, o = new THREE.Group(), q = 1.02;
      o.add(box(1, 1, 1, 0.12, black, 5));
      for (let f = 0; f < 4; f++) { const p = decal(dg[f ? (+d + f * 3 + i) % 10 : +d], 0.8, 0.8); p.position.set(0, Math.sin((f * Math.PI) / 2) * 0.503, Math.cos((f * Math.PI) / 2) * 0.503); p.rotation.x = (-f * Math.PI) / 2; o.add(p); }
      o.position.set((c - 1) * q * 1.04, 4.15 - r * q * 1.04, 0); all.add(o);
      const at = i * 0.045, land = 0.75 + i * 0.125;
      tl.fromTo(o.position, { z: 9, y: o.position.y + 3 }, { z: 0, y: o.position.y, duration: 0.55, ease: 'expo.out' }, at);
      tl.fromTo(o.rotation, { x: -TAU * (2 + (i % 3)) }, { x: 0, duration: land - at, ease: 'power2.out' }, at);
      tl.fromTo(o.scale, { x: 1.12, y: 1.12, z: 1.12 }, { x: 1, y: 1, z: 1, duration: 0.25, ease: 'power2.out', immediateRender: false }, land - 0.03);
    });
    // senha temporária
    const pw = new THREE.Group(), pl = slab(3.16, 0.82, 0.14, 0.3, black); pw.add(pl); s.scene.add(pw); pw.position.set(0, 0.62, 0.45);
    [...'k7mpx4tq'].forEach((ch, i) => {
      const p = decal(label(128, 160, (g) => { g.fillStyle = '#ff3d62'; g.font = '700 124px "JetBrains Mono"'; g.textAlign = 'center'; g.fillText(ch, 64, 118); }), 0.36, 0.45);
      p.position.set((i - 3.5) * 0.345, 0.0, 0.012); pw.add(p);
      tl.fromTo(p.scale, { x: 0.001, y: 0.001 }, { x: 1, y: 1, duration: 0.16, ease: 'back.out(3)' }, 2.25 + i * 0.0625);
    });
    tl.fromTo(pw.position, { y: -2.2, z: 6 }, { y: 0.98, z: 0.45, duration: 0.5, ease: 'expo.out' }, 2);
    tl.to(all.position, { y: 0.3, duration: 0.5, ease: 'expo.out' }, 2);
    // botão Conectar
    const bt = new THREE.Group(), bs = slab(3.16, 0.92, 0.2, 0.42, mat(C.carmine, { roughness: 0.25 })); bt.add(bs); s.scene.add(bt);
    const bl = decal(label(1024, 298, (g) => { g.fillStyle = '#fff'; g.font = '600 124px Inter'; g.textAlign = 'center'; g.fillText('Conectar', 440, 192); g.strokeStyle = '#fff'; g.lineWidth = 13; g.lineCap = g.lineJoin = 'round'; g.beginPath(); g.moveTo(752, 149); g.lineTo(850, 149); g.moveTo(808, 107); g.lineTo(850, 149); g.lineTo(808, 191); g.stroke(); }), 3.16, 0.92); bl.position.z = 0.012; bt.add(bl);
    tl.fromTo(bt.position, { x: 0, y: -2.6, z: 7 }, { y: -0.12, z: 0.75, duration: 0.55, ease: 'expo.out' }, 3);
    press(tl, bt, 4.0, 0.3);
    const cu = cursor3D(1.15); s.scene.add(cu); cu.rotation.set(-0.1, -0.25, 0.05);
    tl.fromTo(cu.position, { x: 5, y: -4, z: 3 }, { x: 0.95, y: -0.2, z: 1.35, duration: 0.7, ease: 'power3.out' }, 3.2);
    tl.to(cu.position, { z: 0.98, duration: 0.08, ease: 'power2.in' }, 3.93).to(cu.position, { z: 1.4, duration: 0.3 }, 4.05);
    tl.fromTo(cam, { x: -2.4, y: 4.4, z: 14 }, { x: 0.5, y: 3.4, z: 17.4, duration: 1.9, ease: 'power2.out' }, 0);
    tl.to(cam, { x: 1.1, y: 3.0, ty: 3.1, z: 22, duration: 0.9, ease: 'power2.inOut' }, 1.9);
    tl.to(cam, { x: -0.6, z: 21.3, duration: 1.7, ease: 'sine.inOut' }, 2.8);
    const a = text(s.camera, ['9 dígitos'], { size: 212, y: 410, D: 26, color: C.ink }), b = text(s.camera, ['e uma senha.'], { size: 168, y: 570, D: 26, color: C.ink });
    a.in(tl, 0.15); b.in(tl, 2);
    return { sub: () => { s.scene.userData.floor.position.y = -1.2; } };
  });
  s4.iris = { at: 13.45, dur: 0.55, x: 560, y: 1480 };
  L.push(s4);

  // 14–19 · Só entra quem você deixa. --------------------------------------------------
  const s5 = scene(14, 19, { color: C.carmine, key: 1.9, dome: 1.3, catcher: false, target: [0, 2, 0], range: 8, cam: { x: 0, y: 2.6, z: 17.5, ty: 3.1 } }, (s, tl, cam) => {
    const k = 3.75 / 444, card = new THREE.Group(), g0 = new THREE.Group(); s.scene.add(g0); g0.add(card);
    s.scene.userData.floor.position.y = -1.4;
    card.add(slab(3.75, 520 * k, 20 * k, 0.2, mat('#0D0D0E', { roughness: 0.3 })));
    const f = decal(rounded(I.request, 60), 3.75, 520 * k); f.position.z = 0.006; card.add(f);
    const put = (o, x, y, w, h, z = 0) => o.position.set((x + w / 2 - 222) * k, (260 - y - h / 2) * k, z);
    const piece = (n, x, y, w, h, m, z, off) => {
      const o = new THREE.Group(); o.add(slab(w * k, h * k, 12 * k, 0.24, m));
      const on = decal(rounded(I[n], 36), w * k, h * k); on.position.z = 0.008; o.add(on);
      if (off) { const q = decal(rounded(I[off], 36), w * k, h * k); q.position.z = 0.01; o.add(q); o.userData.off = q.material; }
      put(o, x, y, w, h, z); card.add(o); return o;
    };
    const perms = [1, 2, 3].map((i) => piece(`perm-${i}`, 27 + (i - 1) * 132.66, 257.2, 124.66, 71.5, mat('#1b0a0f', { roughness: 0.3 }), 0.2, `perm-${i}-off`));
    piece('btn-recusar', 27, 429.5, 152, 46, mat('#141415', { roughness: 0.35 }), 0.12);
    const ok = piece('btn-aceitar', 189, 429.5, 228, 46, mat('#12805A', { roughness: 0.25 }), 0.2);
    g0.position.set(0, 2.45, 0);
    tl.fromTo(g0.position, { y: -4, z: 4 }, { y: 2.45, z: 0, duration: 0.8, ease: 'expo.out' }, 0);
    tl.fromTo(g0.rotation, { x: -1.0, y: 0.7, z: 0.1 }, { x: -0.1, y: -0.24, z: 0, duration: 1.1, ease: 'expo.out' }, 0);
    tl.to(g0.rotation, { y: 0.2, x: -0.06, duration: 3.6, ease: 'sine.inOut' }, 1.1);
    const cu = cursor3D(0.95); card.add(cu); cu.rotation.set(-0.1, -0.2, 0);
    tl.fromTo(cu.position, { x: 4.4, y: -3.4, z: 2.4 }, { x: perms[0].position.x + 0.12, y: perms[0].position.y - 0.05, z: 0.75, duration: 0.6, ease: 'power3.out' }, 0.85);
    perms.forEach((p, i) => {
      const at = 1.5 + i * 0.5;
      if (i) tl.to(cu.position, { x: p.position.x + 0.12, duration: 0.3, ease: 'power3.inOut' }, at - 0.38);
      tl.to(cu.position, { z: 0.36, duration: 0.07, ease: 'power2.in' }, at - 0.07).to(cu.position, { z: 0.75, duration: 0.16 }, at + 0.03);
      press(tl, p, at, 0.14);
      tl.to(p.userData.off, { opacity: 0, duration: 0.12 }, at);
    });
    tl.to(cu.position, { x: ok.position.x + 0.3, y: ok.position.y - 0.02, duration: 0.5, ease: 'power3.inOut' }, 2.95);
    tl.to(cu.position, { z: 0.36, duration: 0.08, ease: 'power2.in' }, 3.92).to(cu.position, { z: 0.8, duration: 0.2 }, 4.03);
    press(tl, ok, 4, 0.15);
    tl.to(cam, { z: 14.6, y: 2.1, ty: 3.0, duration: 3.6, ease: 'sine.inOut' }, 0.9);
    text(s.camera, ['Só entra quem', 'você deixa.'], { size: 148, y: 330, D: 24 }).in(tl, 0.2);
  });
  s5.iris = { at: 18.45, dur: 0.55, x: 700, y: 1330 };
  L.push(s5);

  // 19–26 · Mexe aqui, acontece lá. ----------------------------------------------------
  L.push(scene(19, 26, { color: C.black, flood: 0, key: 2.4, dome: 1.0, env: 0.75, keyPos: [-6, 10, 6], target: [0, 1.6, 0], vignette: 0.25, range: 10, cam: { x: 1.6, y: 3.4, z: 12.6, tx: -0.45, ty: 2.15, tz: 2.5 } }, (s, tl, cam) => {
    const sc = screens(I.bar), l = laptop(sc.ts), m = monitor(sc.td);
    l.grp.position.set(-0.55, 0, 3.4); l.grp.rotation.y = 0.16; l.lid.rotation.x = -0.22; l.grp.scale.setScalar(1.06);
    m.grp.position.set(0.45, 1.7, -3.2); m.grp.rotation.y = -0.16;
    const pod = box(3.0, 1.7, 2.2, 0.08, mat('#1A1A1D', { roughness: 0.35 })); pod.position.set(0.45, 0.85, -3.3); s.scene.add(pod, l.grp, m.grp);
    // a seta liga os dois
    const ar = arrow([[-1.9, -0.6], [-0.9, 0.95], [-0.35, 0.3], [0.75, 1.75], [1.15, 1.3], [2.0, 2.45]], { w: 0.1, d: 0.1, head: 0.44, m: mat(C.carmine, { roughness: 0.3, emissive: col('#DB143C'), emissiveIntensity: 0.55 }) });
    ar.grp.position.set(0.05, 2.45, 0.9); s.scene.add(ar.grp);
    const A = { p: 0, a: 0 };
    tl.to(A, { p: 1, duration: 0.75, ease: 'power2.in' }, 2.1);
    tl.to(cam, { x: -0.6, y: 3.3, z: 12.0, duration: 2.0, ease: 'sine.inOut' }, 0);
    tl.to(cam, { x: 0.2, y: 5.4, z: 21.5, tx: 0.05, ty: 3.6, tz: -0.5, duration: 1.0, ease: 'power3.inOut' }, 1.95);
    const back = new THREE.Group(); back.add(m.grp, pod); s.scene.add(back);
    tl.fromTo(back.position, { y: 11 }, { y: 0, duration: 0.55, ease: 'power3.in' }, 1.95);
    tl.fromTo(cam, { shake: 0.09 }, { shake: 0, duration: 0.25, immediateRender: false }, 2.5);
    tl.to(cam, { x: -1.5, z: 20.6, duration: 4, ease: 'sine.inOut' }, 2.95);
    tl.fromTo(m.head.rotation, { x: 0 }, { x: -0.06, duration: 0.08, yoyo: true, repeat: 1 }, 2.85);
    text(s.camera, ['Mexe aqui,'], { size: 188, y: 400, D: 40 }).in(tl, 0.25);
    text(s.camera, ['acontece lá.'], { size: 188, y: 575, D: 40 }).in(tl, 2.9);
    const K = { x: 1560, y: 960, fix: 0, pr: 0 };
    tl.to(K, { x: 1440, y: 372, duration: 0.95, ease: 'power3.inOut' }, 0.3);
    tl.fromTo(K, { pr: 0 }, { pr: 1, duration: 0.45, ease: 'none', immediateRender: false }, 1.5);
    tl.to(K, { fix: 0.98, duration: 3.2, ease: 'power1.inOut' }, 1.55).set(K, { fix: 1 }, 5);
    tl.to(K, { x: 1230, y: 640, duration: 0.8, ease: 'power2.inOut' }, 1.95).to(K, { x: 980, y: 560, duration: 0.9, ease: 'sine.inOut' }, 3.2).to(K, { x: 1330, y: 450, duration: 0.8, ease: 'power2.inOut' }, 4.2);
    tl.fromTo(m.head.scale, { x: 1, y: 1 }, { x: 1.035, y: 1.035, duration: 0.1, yoyo: true, repeat: 1, immediateRender: false }, 5);
    return { frame: (u) => { tl.time(Math.max(0, u)); sc.draw({ fix: K.fix, cx: K.x, cy: K.y, press: K.pr }); }, sub: () => ar.set(A.p, A.a) };
  }));

  // 26–32 · Arquivos e pastas inteiras. / Chat -----------------------------------------
  L.push(scene(26, 32, { color: C.white, key: 1.45, dome: 1.3, flood: 0.42, catcher: false, target: [0, 2, 0], range: 10, cam: { x: -1.5, y: 4.2, z: 20, ty: 3.2 } }, (s, tl, cam) => {
    const folder = (c) => {
      const g = new THREE.Group(), m1 = mat(c, { roughness: 0.32, emissive: col(c), emissiveIntensity: 0.28 }), m2 = mat(new THREE.Color(c).multiplyScalar(0.62).getStyle(), { roughness: 0.4 });
      const back = slab(1.3, 0.95, 0.09, 0.06, m2), tab = slab(0.55, 0.3, 0.07, 0.06, m2), pg = slab(1.1, 0.86, 0.04, 0.03, mat('#ffffff', { roughness: 0.6, clearcoat: 0 })), fr = slab(1.32, 0.8, 0.09, 0.07, m1), piv = new THREE.Group();
      tab.position.set(-0.37, 0.47, 0); pg.position.set(0, 0.1, 0.07); piv.position.set(0, -0.47, 0.13); fr.position.y = 0.4; piv.add(fr); piv.rotation.x = 0.24;
      g.add(back, tab, pg, piv); return g;
    };
    const sheet = () => { const g = new THREE.Group(); g.add(slab(0.8, 1.04, 0.06, 0.05, mat('#ffffff', { roughness: 0.5, clearcoat: 0.2 }))); const d = decal(label(160, 208, (q) => { q.fillStyle = C.carmine; rr(q, 24, 24, 52, 52, 10); q.fill(); q.fillStyle = '#c3c3ca'; [100, 126, 152].forEach((y, i) => { rr(q, 24, y, 112 - i * 22, 12, 6); q.fill(); }); }), 0.8, 1.04); d.position.z = 0.006; g.add(d); return g; };
    const curve = new THREE.CatmullRomCurve3([V(-7, -0.6, 7), V(-1.9, 1.5, 2.6), V(1.0, 2.9, 0.4), V(-0.5, 3.9, -1.6), V(2.6, 4.4, -3.4), V(8, 5.2, -5)]);
    const fly = [];
    for (let i = 0; i < 15; i++) { const o = i % 3 === 1 ? sheet() : folder(i % 3 ? C.carmine : C.black); o.scale.setScalar(i % 3 === 1 ? 1.15 : 1.35); s.scene.add(o); fly.push({ o, i }); }
    // cartão real de transferência
    const [cc, cg] = canvas(1200, 300), ct = tex(cc), tr = new THREE.Group(); tr.add(slab(3.7, 0.925, 0.13, 0.16, mat('#121213', { roughness: 0.3 }))); const cd = decal(ct, 3.7, 0.925); cd.position.z = 0.008; tr.add(cd); s.camera.add(tr);
    const drawT = (p) => {
      const g = cg; g.clearRect(0, 0, 1200, 300);
      g.fillStyle = 'rgba(219,20,60,.24)'; rr(g, 46, 88, 124, 124, 28); g.fill(); g.strokeStyle = '#ff4d6a'; g.lineWidth = 9; g.lineCap = g.lineJoin = 'round'; g.beginPath(); g.moveTo(108, 172); g.lineTo(108, 118); g.moveTo(86, 140); g.lineTo(108, 118); g.lineTo(130, 140); g.moveTo(84, 188); g.lineTo(132, 188); g.stroke();
      g.fillStyle = '#f2f2f2'; g.font = '600 50px Inter'; g.fillText('driver-impressora.zip', 212, 104); g.textAlign = 'right'; g.fillStyle = '#d0d0d0'; g.fillText(`${Math.round(p * 100)}%`, 1148, 104); g.textAlign = 'left';
      g.fillStyle = '#2a2a2c'; rr(g, 212, 140, 936, 24, 12); g.fill(); const lg = g.createLinearGradient(212, 0, 1148, 0); lg.addColorStop(0, '#e8204a'); lg.addColorStop(1, '#db143c'); g.fillStyle = lg; rr(g, 212, 140, Math.max(24, 936 * p), 24, 12); g.fill();
      g.fillStyle = '#a5a5a8'; g.font = '500 42px Inter'; g.fillText(p < 1 ? `${Math.round(p * 30)} MB / 30 MB    2,1 MB/s` : 'Concluído', 212, 226); ct.needsUpdate = true;
    };
    const cz = -14; tl.fromTo(tr.position, { x: 0.05, y: -5.2, z: cz }, { y: -1.72, duration: 0.6, ease: 'expo.out' }, 0.5);
    tr.rotation.set(-0.12, 0.16, 0); tl.to(tr.position, { y: -5.4, duration: 0.4, ease: 'power3.in' }, 3.1);
    const a = text(s.camera, ['Arquivos e', 'pastas inteiras.'], { size: 146, y: 340, D: 26, color: C.ink }); a.in(tl, 0.1); a.out(tl, 3.1);
    const F = { k: 0 }; tl.to(F, { k: 1, duration: 0.55, ease: 'power2.in' }, 3.0);
    // chat
    const bub = (lines, w, me) => {
      const g = new THREE.Group(), hh = 0.95; g.add(slab(w, hh, 0.3, 0.26, mat(me ? C.carmine : '#161618', { roughness: 0.28 })));
      const pw = Math.round((w / hh) * 260), d = decal(label(pw, 260, (q) => { q.fillStyle = '#fff'; q.font = '500 88px Inter'; q.textAlign = 'center'; q.fillText(lines, pw / 2, 160); }), w, hh); d.position.z = 0.008; g.add(d); return g;
    };
    const b1 = bub('Voltou a imprimir!', 3.5, false), b2 = bub('Fechado. Só chamar.', 3.65, true), b3 = bub('Valeu!', 1.75, false), bb = new THREE.Group(); bb.add(b1, b2, b3); bb.scale.setScalar(0.88); bb.position.z = cz; s.camera.add(bb);
    const x0 = V(-0.12, 0.2, 0), x1 = V(0.12, -1.0, 0); b3.position.set(-0.98, -2.2, 0); b3.rotation.set(-0.05, 0.25, 0.02); b1.position.copy(x0); b2.position.copy(x1); b1.rotation.set(-0.05, 0.28, 0.03); b2.rotation.set(-0.05, -0.26, -0.02);
    for (const [b, at] of [[b1, 3.5], [b2, 4.25], [b3, 5]]) { tl.fromTo(b.scale, { x: 0.001, y: 0.001, z: 0.001 }, { x: 1, y: 1, z: 1, duration: 0.5, ease: 'back.out(2)' }, at); }
    tl.to(b1.rotation, { y: 0.12, duration: 2.4, ease: 'none' }, 3.5).to(b2.rotation, { y: -0.12, duration: 1.7, ease: 'none' }, 4.25);
    text(s.camera, ['E chat, na', 'mesma tela.'], { size: 168, y: 380, D: 26, color: C.ink }).in(tl, 3.45);
    tl.to(cam, { x: 1.2, y: 3.4, z: 17, duration: 6, ease: 'sine.inOut' }, 0);
    return {
      frame: (u) => drawT(smooth(lin(u, 0.7, 2.75))),
      sub: (t) => fly.forEach(({ o, i }) => {
        const q = (t * 0.3 + F.k * 0.75 - i * 0.078 + 0.66), on = q > 0.02 && q < 0.985; o.visible = on;
        if (!on) return; curve.getPoint(q, o.position); const w = i * 2.1; o.position.x += Math.sin(w) * 0.55; o.position.y += Math.cos(w * 1.7) * 0.35;
        o.rotation.set(Math.sin(t * 1.6 + w) * 0.28 - 0.1, Math.sin(t * 1.2 + w * 2) * 0.55, Math.sin(t * 1.4 + w * 3) * 0.24);
      }),
    };
  }));

  // 32–37 · Cifrado de ponta a ponta. / Sem modo oculto. --------------------------------
  L.push(scene(32, 37, { color: '#060607', flood: 0, key: 2.8, dome: 0.8, env: 1.0, keyPos: [-4, 9, 6], target: [0, 2, 0], vignette: 0.3, glow: 1.2, range: 9, panel: 8, cam: { x: -4.5, y: 3.2, z: 11, tx: -0.8, ty: 2.5 } }, (s, tl, cam) => {
    const g = new THREE.Group(); g.position.set(0, 2.35, 0); g.rotation.z = 0.42; s.scene.add(g);
    s.scene.userData.floor.position.y = -1.6;
    const ar = arrow([[-9, 0], [3.1, 0]], { w: 0.24, d: 0.24, head: 0.95, m: mat(C.carmine, { emissive: col('#ff1f4b'), emissiveIntensity: 1.5, roughness: 0.4 }) }); ar.set(1); g.add(ar.grp);
    const lamp = new THREE.PointLight('#ff2a50', 22, 9, 1.6); lamp.position.set(0, -1.6, 1.6); g.add(lamp);
    const hex = 'A254:69FF:B26C:BADE:24BB:E179:6B18:77C1';
    const ring = (i) => {
      const o = new THREE.Shape(), q = 0.72, r = 0.16; o.moveTo(-q + r, -q); o.lineTo(q - r, -q); o.lineTo(q, -q + r); o.lineTo(q, q - r); o.lineTo(q - r, q); o.lineTo(-q + r, q); o.lineTo(-q, q - r); o.lineTo(-q, -q + r);
      const h = new THREE.Path(), z = 0.36; h.moveTo(-z, -z); h.lineTo(-z, z); h.lineTo(z, z); h.lineTo(z, -z); o.holes.push(h);
      const e = new THREE.ExtrudeGeometry(o, { depth: 0.54, bevelEnabled: true, bevelThickness: 0.035, bevelSize: 0.035, bevelSegments: 2 }); e.translate(0, 0, -0.27); e.rotateY(Math.PI / 2);
      const m = shadow(new THREE.Mesh(e, new THREE.MeshPhysicalMaterial({ color: '#2c2c31', metalness: 0.85, roughness: 0.28, clearcoat: 0.6, flatShading: true }))), k = new THREE.Group(); k.add(m);
      const tx = label(256, 512, (c) => { c.fillStyle = '#ff5a78'; c.font = '700 74px "JetBrains Mono"'; c.textAlign = 'center'; for (let r2 = 0; r2 < 5; r2++) c.fillText(hex.replace(/:/g, '').substr((i * 5 + r2 * 4) % 28, 4), 128, 100 + r2 * 92); });
      for (let f = 0; f < 4; f++) { const p = decal(tx, 0.5, 1.0), a = (f * Math.PI) / 2; p.position.set(0, Math.sin(a) * 0.765, Math.cos(a) * 0.765); p.rotation.x = -a; k.add(p); }
      return k;
    };
    const N = 7;
    for (let i = 0; i < N; i++) {
      const r = ring(i), x = 1.9 - i * 0.74, at = 0.5 + i * 0.25; g.add(r); r.position.x = x;
      tl.fromTo(r.position, { x: x + (i % 2 ? -1 : 1) * 0.3, y: i % 2 ? 6 : -6, z: 3 }, { x, y: 0, z: 0, duration: 0.42, ease: 'power3.in' }, at - 0.42);
      tl.fromTo(r.rotation, { x: (i % 2 ? 1 : -1) * 2.8 }, { x: 0, duration: 0.42, ease: 'power2.in' }, at - 0.42);
      tl.fromTo(cam, { shake: 0.035 }, { shake: 0, duration: 0.14, immediateRender: false }, at);
      tl.to(r.rotation, { x: (i % 2 ? 1 : -1) * Math.PI / 2, duration: 0.5, ease: 'back.inOut(1.6)' }, 3.0 + i * 0.05);
    }
    tl.to(cam, { x: 1.8, y: 2.6, z: 15.5, tx: 0, ty: 3.0, duration: 2.6, ease: 'power2.inOut' }, 0);
    tl.to(cam, { x: 3.0, y: 3.4, z: 18.5, tx: 0.55, ty: 3.35, duration: 2.4, ease: 'sine.inOut' }, 2.6);
    const a = text(s.camera, ['Cifrado de', 'ponta a ponta.'], { size: 148, y: 380, D: 26 }); a.in(tl, 0.2); a.out(tl, 2.62);
    text(s.camera, ['Sem modo', 'oculto.'], { size: 210, y: 420, D: 26 }).in(tl, 3.1);
    return { sub: (t) => { lamp.position.x = -4 + ((t * 5) % 9); ar.m.emissiveIntensity = 1.4 + 0.5 * Math.sin(t * 12.566); } };
  }));

  // 37–40 · Resolvido daqui. -----------------------------------------------------------
  L.push(scene(37, 40, { color: C.carmine, key: 1.9, dome: 1.3, target: [0, 1.6, 0], cam: { x: 2.6, y: 2.6, z: 14, ty: 2.7 } }, (s, tl, cam) => {
    const g = new THREE.Group(); s.scene.add(g); g.rotation.y = -0.3;
    const w = mat('#EDEDF0', { roughness: 0.35 }), k = gloss();
    const b = box(3.1, 1.15, 1.9, 0.16, w, 6); b.position.y = 0.72; g.add(b);
    const top = box(2.7, 0.16, 1.45, 0.07, k); top.position.set(0, 1.31, 0); g.add(top);
    const foot = box(2.8, 0.2, 1.7, 0.06, k); foot.position.y = 0.1; g.add(foot);
    const pn = box(0.9, 0.34, 0.06, 0.03, k); pn.position.set(0.85, 0.85, 0.95); g.add(pn);
    const led = new THREE.Mesh(new THREE.CircleGeometry(0.07, 24), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.1, 1.6, 0.7) })); led.position.set(1.15, 0.85, 0.985); g.add(led);
    const slot = box(2.4, 0.09, 0.1, 0.02, k, 2); slot.position.set(-0.0, 0.42, 0.93); g.add(slot);
    const pt = label(840, 1080, (q) => {
      q.fillStyle = '#fff'; q.fillRect(0, 0, 840, 1080); q.fillStyle = '#17925f'; q.beginPath(); q.arc(420, 400, 205, 0, 7); q.fill();
      q.strokeStyle = '#fff'; q.lineWidth = 50; q.lineCap = q.lineJoin = 'round'; q.beginPath(); q.moveTo(326, 406); q.lineTo(394, 474); q.lineTo(518, 330); q.stroke();
      q.fillStyle = '#0d0d0d'; q.textAlign = 'center'; q.font = '700 92px SG'; q.letterSpacing = '-3px'; q.fillText('Página de teste', 420, 770);
    });
    const pp = new THREE.Group(), sheet = box(2.1, 2.7, 0.03, 0.012, mat('#ffffff', { roughness: 0.6, clearcoat: 0 }), 2), pd = decal(pt, 2.1, 2.7); pd.position.z = 0.018; pp.add(sheet, pd); g.add(pp);
    renderer.localClippingEnabled = true; // a folha só existe acima da tampa
    for (const o of [sheet, pd]) { o.material.clippingPlanes = [new THREE.Plane(V(0, 1, 0), -1.25)]; o.material.clipShadows = true; } pp.rotation.x = -0.1; pp.position.set(0, 0, -0.15);
    [0, 0.25, 0.5, 0.75].forEach((t, i) => tl.fromTo(pp.position, { y: 0.0 + i * 0.52 }, { y: 0.0 + (i + 1) * 0.52, duration: 0.17, ease: 'power2.out', immediateRender: i === 0 }, t + 0.25));
    tl.fromTo(g.scale, { x: 1, y: 1 }, { x: 1.03, y: 0.95, duration: 0.06, yoyo: true, repeat: 7, ease: 'none' }, 0.25);
    tl.fromTo(pp.rotation, { z: 0 }, { z: 0.035, duration: 0.12, yoyo: true, repeat: 1, ease: 'power1.inOut' }, 1.25);
    tl.to(cam, { x: -0.6, y: 2.5, z: 12.4, ty: 2.65, duration: 3, ease: 'power2.out' }, 0);
    text(s.camera, ['Resolvido', 'daqui.'], { size: 208, y: 370, D: 24 }).in(tl, 1.0, { stagger: 0.25 });
  }));

  // 40–45 · Assinatura -----------------------------------------------------------------
  L.push(scene(40, 45, { color: '#FAFAFB', flood: 0.45, key: 1.4, dome: 1.4, catcher: false, target: [0, 3.2, 0], range: 8, wallZ: -5, vignette: 0.04, cam: { x: 0, y: 3.9, z: 20, ty: 2.95 } }, (s, tl, cam) => {
    const k = 4.0 / 585, g = new THREE.Group(); s.scene.add(g); g.position.set(0, 3.95, 0); s.scene.userData.floor.position.y = -1.5;
    const pk = mat('#050505', { roughness: 0.3 }), bars = LOGO.bars.map((x, i) => {
      const h = (LOGO.bottom - LOGO.top) * k, b = box(LOGO.bw * k, h, 0.4, 0.006, pk, 1), [px] = logoXY(x, 0, k), y = logoXY(0, (LOGO.top + LOGO.bottom) / 2, k)[1];
      b.position.set(px, y, -0.25); g.add(b);
      tl.fromTo(b.position, { y: 9 }, { y, duration: 0.24, ease: 'power3.in' }, i * 0.11 - 0.02);
      tl.fromTo(cam, { shake: 0.05 }, { shake: 0, duration: 0.1, immediateRender: false }, i * 0.11 + 0.22);
      return b;
    });
    const ar = arrow(LOGO.line.map(([x, y]) => logoXY(x, y, k)), { w: 0.093, d: 0.13, head: 0.55, m: mat('#ff0a0a', { roughness: 0.35 }) }); ar.grp.position.z = 0.1; g.add(ar.grp);
    const A = { p: 0 }; tl.to(A, { p: 1, duration: 0.42, ease: 'power2.in' }, 0.6);
    tl.fromTo(g.rotation, { y: 0.9, x: 0.15 }, { y: 0, x: 0, duration: 1.0, ease: 'power3.inOut' }, 0);
    // logo oficial, sem redesenho, assume quando tudo fica de frente
    const lg = decal(tex(I.logo), 4.0, (4.0 * 377) / 585); lg.position.set(0, 3.95, 0.45); lg.material.opacity = 0; s.scene.add(lg);
    tl.to(lg.material, { opacity: 1, duration: 0.05 }, 1.0);
    tl.set(g.scale, { x: 0.0001, y: 0.0001, z: 0.0001 }, 1.05);
    tl.fromTo(lg.scale, { x: 1.09, y: 1.09 }, { x: 1, y: 1, duration: 0.6, ease: 'expo.out' }, 1.0);
    tl.fromTo(cam, { shake: 0.1 }, { shake: 0, duration: 0.3, immediateRender: false }, 1.0);
    tl.to(cam, { z: 18.6, duration: 3.9, ease: 'sine.out' }, 1.05);
    // "BreakDesk": Desk em carmim, como no app
    const o = { size: 184, y: 1235, D: 16, align: 'left' }, [, mg] = canvas(8, 8); mg.font = `700 ${o.size}px SG`; mg.letterSpacing = `${o.size * -0.055}px`;
    const w1 = mg.measureText('Break').width, w2 = mg.measureText('Desk').width, x1 = 540 - (w1 + w2) / 2;
    const t1 = text(s.camera, ['Break'], { ...o, color: C.ink, x: x1 }), t2 = text(s.camera, ['Desk'], { ...o, color: C.carmine, x: x1 + w1 });
    t1.in(tl, 1.0, { duration: 0.6 }); t2.in(tl, 1.12, { duration: 0.6 });
    text(s.camera, ['Acesso remoto e suporte de TI'], { size: 62, y: 1350, D: 16, color: C.ink, weight: 500, track: -0.025 }).in(tl, 1.5, { stagger: 0.05 });
    text(s.camera, ['Breakup Tecnologia'], { size: 50, y: 1440, D: 16, color: '#77777e', weight: 500, track: -0.02 }).in(tl, 2.0, { stagger: 0.08 });
    return { sub: () => ar.set(A.p) };
  }));
  return L;
}
