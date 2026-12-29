// node render.js still 1.0,12.5 [amostras]   -> out/stills/*.jpg
// node render.js scenes 0,1,2 [amostras]     -> out/seg/NN.mp4 (quase sem perdas)
// node render.js scenes 8 8 76-96            -> só os quadros 76 a 95 da cena, em out/seg/08-trecho.mp4
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = dirname(fileURLToPath(import.meta.url));
const [mode = 'still', list = '1', samples = '8', trecho = ''] = process.argv.slice(2);
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };
let sink = null;
const server = createServer(async (q, r) => {
  try {
    if (q.method === 'POST') {
      const parts = [];
      for await (const c of q) parts.push(c);
      if (sink && !sink.write(Buffer.concat(parts))) await once(sink, 'drain');
      return r.end('ok');
    }
    const p = decodeURIComponent(q.url.split('?')[0]);
    const f = await readFile(join(ROOT, p === '/' ? 'index.html' : p));
    r.writeHead(200, { 'content-type': MIME[extname(p) || '.html'] || 'application/octet-stream' });
    r.end(f);
  } catch { r.writeHead(404); r.end(); }
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const ff = (args) => {
  const p = spawn('ffmpeg', ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', '1080x1920', '-r', '30', '-i', '-', '-vf', 'vflip', ...args], { stdio: ['pipe', 'inherit', 'inherit'] });
  sink = p.stdin;
  return async () => { sink = null; p.stdin.end(); await once(p, 'close'); };
};
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
page.on('console', (m) => { if (!/GL Driver/.test(m.text())) console.log('[page]', m.text()); });
page.on('pageerror', (e) => console.log('[erro]', e.message));
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.waitForFunction('window.ready', null, { timeout: 60000 });
const shot = (f) => page.evaluate(([f, n]) => window.shoot(f, n), [f, +samples]);
if (mode === 'still') {
  await mkdir(join(ROOT, 'out/stills'), { recursive: true });
  for (const t of list.split(',')) {
    const a = Date.now();
    const done = ff(['-frames:v', '1', '-q:v', '2', join(ROOT, `out/stills/${(+t).toFixed(2).padStart(5, '0')}.jpg`)]);
    await shot(Math.round(+t * 30));
    await done();
    console.log(t, Date.now() - a, 'ms');
  }
} else {
  await mkdir(join(ROOT, 'out/seg'), { recursive: true });
  const info = await page.evaluate('window.info');
  for (const k of list.split(',').map(Number)) {
    const { start, end } = info[k], a = Date.now(), f0 = Math.round(start * 30), f1 = Math.round(end * 30), [a0, a1] = trecho ? trecho.split('-').map(Number) : [0, f1 - f0];
    const done = ff(['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '7', '-pix_fmt', 'yuv444p', join(ROOT, `out/seg/${String(k).padStart(2, '0')}${trecho && '-trecho'}.mp4`)]);
    for (let f = f0 + a0; f < f0 + a1; f++) await shot(f);
    await done();
    console.log('cena', k, f1 - f0, 'frames', ((Date.now() - a) / 1000).toFixed(0), 's');
  }
}
await browser.close();
server.close();
