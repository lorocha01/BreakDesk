import { renderer, renderFrame, readFrame } from './engine.js';
import { build } from './scenes.js';
document.body.append(renderer.domElement);
const scenes = await build();
window.info = scenes.map((s) => ({ start: s.start, end: s.end }));
window.shoot = async (f, n) => {
  for (const s of scenes) await s.prepare?.(f / 30);
  renderFrame(scenes, f, n);
  await fetch('/frame', { method: 'POST', body: readFrame() });
};
window.ready = 1;
