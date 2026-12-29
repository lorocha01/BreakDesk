// Render offline: cada frame é a média de N sub-frames (motion blur, anti-alias,
// sombra de área e oclusão ambiente reais) seguida de bloom, tone map e dither.
import * as THREE from 'three';

export const W = 1080, H = 1920, FPS = 30;
const SHUTTER = 0.55 / FPS;

export const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true, antialias: false });
renderer.setSize(W, H, false);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
renderer.autoClear = false;

const rt = (w, h, depth) =>
  new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: depth, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
const rtA = rt(W, H, true), rtB = rt(W, H, true), acc = rt(W, H, false);
const b1 = rt(W / 4, H / 4, false), b2 = rt(W / 4, H / 4, false), b3 = rt(W / 8, H / 8, false), b4 = rt(W / 8, H / 8, false);

const quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
quad.frustumCulled = false;
const quadScene = new THREE.Scene();
quadScene.add(quad);
const VS = 'varying vec2 v;void main(){v=uv;gl_Position=vec4(position.xy,0.,1.);}';
const pass = (fragmentShader, uniforms, extra = {}) =>
  new THREE.ShaderMaterial({ vertexShader: VS, fragmentShader, uniforms, depthTest: false, depthWrite: false, ...extra });
const blit = (mat, target) => {
  quad.material = mat;
  renderer.setRenderTarget(target);
  renderer.render(quadScene, quadCam);
};

const accMat = pass(
  `varying vec2 v;uniform sampler2D a,b;uniform float w,r;uniform vec2 c;
   void main(){vec3 x=texture2D(a,v).rgb;
     if(r>=0.){vec2 p=(v-c)*vec2(${W}.,${H}.);x=length(p)<r?texture2D(b,v).rgb:x;}
     gl_FragColor=vec4(min(x,vec3(12.))*w,1.);}`,
  { a: { value: null }, b: { value: null }, w: { value: 1 }, r: { value: -1 }, c: { value: new THREE.Vector2() } },
  { blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendEquation: THREE.AddEquation },
);
const brightMat = pass(
  `varying vec2 v;uniform sampler2D a;uniform vec2 px;void main(){vec3 s=vec3(0.);
    for(int x=-1;x<=1;x+=2)for(int y=-1;y<=1;y+=2){vec3 c=texture2D(a,v+vec2(x,y)*px).rgb;float l=max(c.r,max(c.g,c.b));s+=c*smoothstep(1.15,2.2,l);}
    gl_FragColor=vec4(s*.25,1.);}`,
  { a: { value: null }, px: { value: new THREE.Vector2(1 / W, 1 / H) } },
);
const blurMat = pass(
  `varying vec2 v;uniform sampler2D a;uniform vec2 d;void main(){vec3 s=vec3(0.);float n=0.;
    for(int i=-9;i<=9;i++){float f=float(i);float w=exp(-f*f/32.);s+=texture2D(a,v+d*f).rgb*w;n+=w;}gl_FragColor=vec4(s/n,1.);}`,
  { a: { value: null }, d: { value: new THREE.Vector2() } },
);
// Khronos PBR Neutral: preserva as cores da marca e da UI, só comprime os realces.
const outMat = pass(
  `varying vec2 v;uniform sampler2D a,g1,g2;uniform float glow,vig,seed;
   vec3 neutral(vec3 c){const float s=.8-.04,d=.15;float p=max(c.r,max(c.g,c.b));
     if(p<s)return c;float k=1.-s;float n=1.-k*k/(p+k-s);c*=n/p;float g=1.-1./(d*(p-n)+1.);return mix(c,vec3(n),g);}
   float h(vec2 p){p=fract(p*vec2(123.34,456.21)+seed);p+=dot(p,p+45.32);return fract(p.x*p.y);}
   void main(){vec3 c=texture2D(a,v).rgb+glow*(texture2D(g1,v).rgb*.55+texture2D(g2,v).rgb*.6);
     vec2 q=(v-.5)*vec2(.8,1.);c*=1.-vig*smoothstep(.25,.85,length(q));
     c=neutral(c);c=mix(c*12.92,1.055*pow(max(c,vec3(1e-5)),vec3(1./2.4))-.055,step(.0031308,c));
     float n=h(gl_FragCoord.xy)+h(gl_FragCoord.yx+7.)-1.;gl_FragColor=vec4(c+n*2.2/255.,1.);}`,
  { a: { value: null }, g1: { value: null }, g2: { value: null }, glow: { value: 1 }, vig: { value: 0.12 }, seed: { value: 0 } },
);

const halton = (i, b) => { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; };

function drawScene(s, t, i, N, target) {
  s.seek(t);
  const cam = s.camera;
  cam.setViewOffset(W, H, halton(i + 1, 2) - 0.5, halton(i + 1, 3) - 0.5, W, H);
  // luz principal amostrada num disco; luz de domo amostrada no hemisfério (= AO)
  const a = i * 2.39996, r = Math.sqrt((i + 0.5) / N);
  if (s.key) {
    const L = s.key, u = L.userData;
    L.position.copy(u.pos);
    L.position.x += Math.cos(a) * r * u.size;
    L.position.y += Math.sin(a) * r * u.size * 0.6;
    L.position.z += Math.sin(a) * r * u.size * 0.6;
    L.target.position.copy(u.target);
    L.target.updateMatrixWorld();
  }
  if (s.dome) {
    const D = s.dome, u = D.userData, y = Math.sqrt(1 - (i + 0.5) / N * 0.86);
    const k = Math.sqrt(1 - y * y);
    D.position.set(Math.cos(a + 1) * k, y, Math.sin(a + 1) * k).multiplyScalar(u.dist).add(u.target);
    D.target.position.copy(u.target);
    D.target.updateMatrixWorld();
  }
  renderer.setRenderTarget(target);
  renderer.setClearColor(0x000000, 1);
  renderer.clear();
  renderer.render(s.scene, cam);
}

/** scenes: [{start,end,...}]; a cena pode ter iris:{at,dur,x,y} que abre a próxima cena em círculo. */
export function renderFrame(scenes, frame, N = 8) {
  const t = frame / FPS;
  const idx = scenes.findIndex((s) => t >= s.start - 1e-6 && t < s.end - 1e-6);
  const s = scenes[idx], next = scenes[idx + 1];
  const ir = s.iris && t + SHUTTER >= s.iris.at ? s.iris : null;
  s.frame?.(t);
  if (ir) next.frame?.(t);
  renderer.setRenderTarget(acc);
  renderer.setClearColor(0x000000, 1);
  renderer.clear();
  for (let i = 0; i < N; i++) {
    const ti = t + (i / N) * SHUTTER;
    drawScene(s, ti - s.start, i, N, rtA);
    accMat.uniforms.r.value = -1;
    if (ir && ti >= ir.at) {
      drawScene(next, ti - next.start, i, N, rtB);
      const p = Math.min(1, (ti - ir.at) / ir.dur);
      accMat.uniforms.b.value = rtB.texture;
      accMat.uniforms.r.value = 2300 * p * p * (2.6 - 1.6 * p);
      accMat.uniforms.c.value.set(ir.x / W, 1 - ir.y / H);
    }
    accMat.uniforms.a.value = rtA.texture;
    accMat.uniforms.w.value = 1 / N;
    blit(accMat, acc);
  }
  brightMat.uniforms.a.value = acc.texture; blit(brightMat, b1);
  const blur = (src, tmp, sx, sy) => {
    blurMat.uniforms.a.value = src.texture; blurMat.uniforms.d.value.set(sx, 0); blit(blurMat, tmp);
    blurMat.uniforms.a.value = tmp.texture; blurMat.uniforms.d.value.set(0, sy); blit(blurMat, src);
  };
  blur(b1, b2, 4 / W, 4 / H);
  brightMat.uniforms.a.value = b1.texture;
  blurMat.uniforms.a.value = b1.texture; blurMat.uniforms.d.value.set(8 / W, 0); blit(blurMat, b4);
  blurMat.uniforms.a.value = b4.texture; blurMat.uniforms.d.value.set(0, 8 / H); blit(blurMat, b3);
  blur(b3, b4, 16 / W, 16 / H);
  const u = outMat.uniforms;
  u.a.value = acc.texture; u.g1.value = b1.texture; u.g2.value = b3.texture;
  u.glow.value = s.glow ?? 0.8; u.vig.value = s.vignette ?? 0.12; u.seed.value = (frame * 0.137) % 1;
  blit(outMat, null);
}

const buf = new Uint8Array(W * H * 4);
export function readFrame() {
  const g = renderer.getContext();
  g.readPixels(0, 0, W, H, g.RGBA, g.UNSIGNED_BYTE, buf);
  return buf;
}
