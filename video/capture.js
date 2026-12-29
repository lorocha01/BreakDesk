// Captura a UI real do BreakDesk (vite dev em :1420) com estado de demonstração.
//   cd desktop && npx vite     e, em outro terminal:     node video/capture.js
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)('playwright');
const OUT = fileURLToPath(new URL('./ui/', import.meta.url));
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 3, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', reducedMotion: 'reduce' });
const open = async (kind) => {
  const p = await ctx.newPage();
  await p.goto('http://localhost:1420/');
  await p.waitForTimeout(1500);
  await p.evaluate(async (kind) => {
    const { setApp, emptyStats } = await import('/src/store/app.ts');
    const { applyTheme } = await import('/src/theme.ts');
    applyTheme('dark');
    const now = Date.now();
    const peer = { deviceId: '371660977', name: 'RECEPCAO-01', os: 'Windows 11 Pro', fingerprint: 'A254:69FF:B26C:BADE:24BB:E179:6B18:77C1', publicKey: 'x' };
    const base = { booted: true, conn: 'online', latency: 12, deviceId: '681260755', toasts: [], notifications: [] };
    setApp(base);
    if (kind === 'session') setApp({ viewer: { sessionId: 'd', peer, mode: 'password', status: 'streaming', monitors: [{ index: 0, name: 'Monitor 1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, primary: true }], currentMonitor: 0, permissions: { input: true, files: true, chat: true }, stats: { ...emptyStats, rttMs: 12, pingMs: 12, fps: 60, route: 'p2p', level: 4 }, chat: [ { id: 'a', from: 'peer', text: 'A impressora não aparece aqui.', ts: now - 9e4 }, { id: 'b', from: 'me', text: 'Já estou vendo. Um minuto!', ts: now - 6e4 } ], unread: 0, transfers: [], startedAt: now - 74e3, authError: null, authBusy: false, authMethods: [], peerOffline: false, endReason: null, quality: 'auto', fps: 60, stream: null, hostName: 'RECEPCAO-01', controls: { canBlockInput: true, inputBlocked: false, volume: { level: 60, muted: false } }, zoom: 'fit', loginScreen: false } });
    if (kind === 'incoming') setApp({ incomingInApp: true, incoming: [{ sessionId: 'i', mode: 'attended', viewer: { ...peer, deviceId: '610761418', name: 'TI - Marcos' }, receivedAt: now, known: true }] });
    if (kind === 'host') setApp({ host: { sessionId: 'h', peer: { ...peer, deviceId: '610761418', name: 'TI - Marcos' }, mode: 'password', permissions: { input: true, files: true, chat: true }, state: 'streaming', authorized: true, startedAt: now - 74e3, chat: [], unread: 0, transfers: [{ id: 't', direction: 'upload', name: 'driver-impressora.zip', bytes: 18.4e6, total: 31.2e6, state: 'active', startedAt: now - 9e3, speed: 2.15e6 }], blockedHotkey: null } });
  }, kind);
  await p.waitForTimeout(900);
  return p;
};
const box = async (p, s) => { const e = await p.$(s); return e && e.boundingBox(); };

const s = await open('session');
console.log('bar', await box(s, '.session-bar'));
await (await s.$('.session-bar')).screenshot({ path: OUT + 'bar.png' });
await s.click('button[aria-label*="Chat"],button[title*="Chat"]');
await s.waitForTimeout(700);
await s.screenshot({ path: OUT + '_session.png' });

const i = await open('incoming');
await i.screenshot({ path: OUT + '_incoming.png' });
const m = await i.$('.request'), mb = await m.boundingBox();
console.log('request', mb, await m.evaluate((e) => getComputedStyle(e).borderRadius));
const names = { Controlar: 'perm-1', Arquivos: 'perm-2', Chat: 'perm-3', Aceitar: 'btn-aceitar', Recusar: 'btn-recusar' };
await i.addStyleTag({ content: '.request button{box-shadow:none!important;transition:none!important}' });
for (const e of await i.$$('.request button')) {
  const r = await e.boundingBox(), t = (await e.innerText()).trim(), n = names[t];
  console.log(t, r.x - mb.x, r.y - mb.y, r.width, r.height, await e.evaluate((x) => getComputedStyle(x).borderRadius));
  await i.screenshot({ path: OUT + n + '.png', clip: r });
  if (n.startsWith('perm')) { await e.click(); await i.mouse.move(5, 5); await i.waitForTimeout(400); await i.screenshot({ path: OUT + n + '-off.png', clip: r }); await e.click(); await i.mouse.move(5, 5); await i.waitForTimeout(200); }
}
await i.addStyleTag({ content: '.request button{visibility:hidden}' });
await m.screenshot({ path: OUT + 'request.png' });

const h = await open('host');
await h.click('text=Transferências');
await h.waitForTimeout(400);
await h.setViewportSize({ width: 1280, height: 1300 });
await h.waitForTimeout(400);
await h.screenshot({ path: OUT + '_host.png' });
await b.close();
