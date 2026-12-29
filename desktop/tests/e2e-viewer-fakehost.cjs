// E2E of the web-mode viewer against the real server, with a scripted in-browser fake host.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { answerUsage, usageScenario } = require('./usage-scenario.cjs');

const APP = 'http://localhost:1420';
const SERVER = process.env.SERVER || 'http://localhost:8090';
const OUT = process.env.OUT || path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });

function log(...a) {
  console.log('[e2e]', ...a);
}

async function fakeHost(page, server, opts) {
  await page.goto(`${APP}/favicon.png`);
  return page.evaluate(
    async ({ server, opts, usageSource }) => {
      const answerUsage = new Function(`return ${usageSource}`)();
      const { newKeypair, signEd25519, verifyEd25519 } = await import('/src/platform/crypto.ts');
      const { bytesToB64 } = await import('/src/lib/b64.ts');
      const kp = await newKeypair();
      const pub = bytesToB64(kp.publicKey);
      const post = async (p, body) => {
        const r = await fetch(`${server}/api/v1${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        if (!r.ok) throw new Error(`${p} ${r.status} ${await r.text()}`);
        return r.json();
      };
      const reg = await post('/devices/register', { publicKey: pub, name: opts.name || 'Fake Host', os: 'Windows 11 (fake)', appVersion: 'test' });
      const ch = await post('/auth/device/challenge', { deviceId: reg.deviceId });
      const sig = await signEd25519(kp.secret, `breakdesk-auth-v1:${ch.nonce}:${reg.deviceId}`);
      const tok = await post('/auth/device/token', { challengeId: ch.challengeId, deviceId: reg.deviceId, signature: sig });
      const H = (window.__host = { id: reg.deviceId, received: [], files: [], uploads: {}, events: [], ended: null });
      const ws = new WebSocket(`${server.replace('http', 'ws')}/ws?token=${encodeURIComponent(tok.token)}`);
      let session = null;
      let pc = null;
      let control = null;
      let filesDc = null;
      const send = (m) => ws.send(JSON.stringify(m));
      H.end = (reason) => send({ type: 'end', sessionId: session.sessionId, reason });
      ws.onmessage = async (ev) => {
        const m = JSON.parse(ev.data);
        H.events.push(m.type);
        if (m.type === 'incoming' && H.down) {
          H.refused = (H.refused || 0) + 1;
          send({ type: 'reject', sessionId: m.sessionId, reason: 'busy' });
        } else if (m.type === 'incoming') {
          // O host decide o modo: com senha, a sessão é aceita na hora e liberada pela senha.
          send({
            type: 'accept',
            sessionId: m.sessionId,
            permissions: { input: true, files: true, chat: true },
            mode: opts.password ? 'password' : 'attended',
          });
        } else if (m.type === 'session_started') {
          session = m;
        } else if (m.type === 'session_ended') {
          H.ended = m.reason;
        } else if (m.type === 'signal') {
          const d = m.data;
          if (d.kind === 'ready') await startPc();
          else if (d.kind === 'answer') {
            const ok = await verifyEd25519(session.peer.publicKey, `breakdesk-sdp-v1:${session.sessionId}:answer:${d.sdp}`, d.sig);
            H.answerSigOk = ok;
            await pc.setRemoteDescription({ type: 'answer', sdp: d.sdp });
          } else if (d.kind === 'ice') {
            await pc.addIceCandidate(d.candidate).catch(() => {});
          } else if (d.kind === 'restart_request') {
            H.restartRequested = true;
          }
        }
      };
      async function startPc() {
        const canvas = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
        canvas.width = 1280;
        canvas.height = 720;
        const g = canvas.getContext('2d');
        let n = 0;
        setInterval(() => {
          n++;
          g.fillStyle = `hsl(${n % 360},60%,40%)`;
          g.fillRect(0, 0, 1280, 720);
          g.fillStyle = '#fff';
          g.font = '48px sans-serif';
          g.fillText(`frame ${n}`, 80, 120);
        }, 33);
        const stream = canvas.captureStream(30);
        pc = new RTCPeerConnection({ iceServers: session.iceServers });
        const tr = pc.addTransceiver(stream.getVideoTracks()[0], { direction: 'sendonly', streams: [stream] });
        const caps = RTCRtpSender.getCapabilities('video').codecs;
        tr.setCodecPreferences([...caps.filter((c) => /h264/i.test(c.mimeType)), ...caps.filter((c) => !/h264/i.test(c.mimeType))]);
        control = pc.createDataChannel('control');
        filesDc = pc.createDataChannel('files');
        filesDc.binaryType = 'arraybuffer';
        control.onopen = () => {
          if (opts.password) control.send(JSON.stringify({ t: 'auth_required', methods: ['password'] }));
          else hello();
        };
        const hello = () =>
          control.send(
            JSON.stringify({
              t: 'hello',
              hostName: opts.name || 'Fake Host',
              os: 'Windows 11',
              monitors: [
                { index: 0, name: 'Monitor 1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, primary: true },
                { index: 1, name: 'Monitor 2', x: 1920, y: 0, width: 1280, height: 1024, scale: 1, primary: false },
              ],
              current: 0,
              permissions: { input: true, files: true, chat: true },
            }),
          );
        const ctl = { restart: 'yes', canBlockInput: true, inputBlocked: false, volume: { level: 80, muted: false }, display: { current: [1920, 1080], own: [1920, 1080], modes: [[1920, 1080], [1366, 768], [1280, 720]] } };
        const sendControls = (reason) => control.send(JSON.stringify({ t: 'controls', ...ctl, reason }));
        // Atalho usado por quem está no computador remoto.
        H.localRelease = () => {
          ctl.inputBlocked = false;
          ctl.canBlockInput = false;
          sendControls('local_release');
        };
        control.onmessage = (e) => {
          const m = JSON.parse(e.data);
          H.received.push(m);
          if (m.t === 'ping') control.send(JSON.stringify({ t: 'pong', id: m.id, ts: m.ts }));
          if (m.t === 'chat') control.send(JSON.stringify({ t: 'chat', id: 'echo-' + m.id, text: 'eco: ' + m.text, ts: Date.now() }));
          if (m.t === 'auth') {
            if (m.password === opts.password) {
              control.send(JSON.stringify({ t: 'auth_result', ok: true, method: 'temporary' }));
              hello();
            } else control.send(JSON.stringify({ t: 'auth_result', ok: false, attemptsLeft: 4 }));
          }
          if (m.t === 'quality' && !H.controlsSent) {
            H.controlsSent = true;
            sendControls();
          }
          if (m.t === 'quality') H.quality = m;
          if (m.t === 'viewport') H.viewport = m;
          if (['usage', 'track_usage', 'track_sites'].includes(m.t)) {
            const answer = answerUsage(m, opts);
            if (answer) control.send(JSON.stringify(answer));
          }
          if (m.t === 'blocked_sites' && opts.blocked) {
            opts.blocked = [...opts.blocked.filter((s) => !(m.allow ?? []).includes(s) && !(m.block ?? []).includes(s)), ...(m.block ?? [])].sort();
            control.send(JSON.stringify({ t: 'blocked_sites', sites: opts.blocked }));
          }
          if (m.t === 'restart') {
            // Como o computador de verdade: entrega o bilhete, some e volta aceitando só ele.
            opts.password = 'bilhete-de-volta';
            H.down = true;
            control.send(JSON.stringify({ t: 'comeback', ticket: opts.password, after: 'restart' }));
          }
          if (m.t === 'block_input') {
            ctl.inputBlocked = m.on;
            sendControls();
          }
          if (m.t === 'display') {
            ctl.display.current = m.size ?? ctl.display.own;
            sendControls();
          }
          if (m.t === 'volume') {
            if (m.level != null) ctl.volume.level = m.level;
            if (m.muted != null) ctl.volume.muted = m.muted;
            sendControls();
          }
          if (m.t === 'monitor') control.send(JSON.stringify({ t: 'monitor_changed', index: m.index, width: 1280, height: 1024 }));
        };
        filesDc.onmessage = (e) => {
          if (typeof e.data !== 'string') {
            const dv = new DataView(e.data);
            const id = dv.getUint32(0);
            H.uploads[id] = (H.uploads[id] || 0) + e.data.byteLength - 8;
            return;
          }
          const m = JSON.parse(e.data);
          H.files.push(m);
          if (m.op === 'ls') {
            filesDc.send(
              JSON.stringify({
                op: 'ls_result',
                reqId: m.reqId,
                path: m.path || '',
                parent: m.path ? '' : null,
                entries: m.path
                  ? [{ name: 'notas.txt', path: 'C:\\Users\\Ana\\notas.txt', isDir: false, size: 11, modified: new Date().toISOString() }]
                  : [
                      { name: 'C:', path: 'C:\\', isDir: true, size: 0, modified: null },
                      { name: 'relatorio.txt', path: 'C:\\relatorio.txt', isDir: false, size: 40000, modified: null },
                    ],
              }),
            );
          } else if (m.op === 'put') {
            filesDc.send(JSON.stringify({ op: 'put_ok', id: m.id }));
          } else if (m.op === 'put_end') {
            filesDc.send(JSON.stringify({ op: 'done', id: m.id, path: 'C:\\Users\\Ana\\Downloads\\BreakDesk\\' + m.id }));
          } else if (m.op === 'get') {
            const data = new Uint8Array(40000).map((_, i) => 65 + (i % 26));
            filesDc.send(JSON.stringify({ op: 'get_meta', id: m.id, files: [{ fileIndex: 0, relPath: 'relatorio.txt', size: data.length }], totalSize: data.length }));
            for (let off = 0; off < data.length; off += 16384) {
              const chunk = data.subarray(off, off + 16384);
              const f = new Uint8Array(8 + chunk.length);
              const dv = new DataView(f.buffer);
              dv.setUint32(0, m.id);
              dv.setUint32(4, 0);
              f.set(chunk, 8);
              filesDc.send(f);
            }
            filesDc.send(JSON.stringify({ op: 'file_end', id: m.id, fileIndex: 0 }));
            filesDc.send(JSON.stringify({ op: 'done', id: m.id }));
          }
        };
        pc.onicecandidate = (e) => e.candidate && send({ type: 'signal', sessionId: session.sessionId, data: { kind: 'ice', candidate: e.candidate.toJSON() } });
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        const sdp = pc.localDescription.sdp;
        const osig = await signEd25519(kp.secret, `breakdesk-sdp-v1:${session.sessionId}:offer:${sdp}`);
        send({ type: 'signal', sessionId: session.sessionId, data: { kind: 'offer', sdp, sig: osig } });
      }
      await new Promise((r) => (ws.onopen = r));
      return reg.deviceId;
    },
    { server, opts, usageSource: answerUsage.toString() },
  );
}

/** Monitoramento: quatro computadores ao vivo, ampliar um, voltar, cair e reconectar. */
async function wallScenario(browser, check) {
  log('=== scenario wall');
  const names = ['RECEPCAO', 'FINANCEIRO', 'ESTOQUE', 'VENDAS'];
  const hosts = [];
  for (const name of names) {
    const page = await (await browser.newContext()).newPage();
    const id = await fakeHost(page, SERVER, { name, password: name === 'VENDAS' ? null : 'segredo-123' });
    hosts.push({ id, page });
  }
  const H = (i, f, a) => hosts[i].page.evaluate(f, a);
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 760 }, deviceScaleFactor: 2, colorScheme: 'dark' });
  await ctx.addInitScript((server) => {
    if (!localStorage.getItem('breakdesk.web.settings.v1')) localStorage.setItem('breakdesk.web.settings.v1', JSON.stringify({ serverUrl: server, theme: 'dark' }));
  }, SERVER);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => check(false, `viewer page error: ${e.message}`));
  const shot = (n) => page.screenshot({ path: path.join(OUT, `wall-${n}.png`) });
  const state = (i, s, timeout = 20000) => page.waitForSelector(`[data-testid=tile-${i}][data-state=${s}]`, { timeout });
  const open = async () => {
    await page.goto(APP);
    await page.waitForSelector('[data-testid=connection-status][data-state=online]', { timeout: 15000 });
    await page.click('[data-testid=nav-monitor]');
  };
  await open();
  await shot('vazio');

  const add = async (i, password) => {
    await page.click(`[data-testid=tile-add-${i}]`);
    await page.fill(`[data-testid=tile-id-${i}]`, hosts[i].id);
    if (password) await page.fill(`[data-testid=tile-password-${i}]`, password);
    await page.click(`[data-testid=tile-submit-${i}]`);
  };
  await add(0, 'segredo-123');
  await add(1, 'segredo-123');
  await add(2); // sem senha: o quadro pergunta
  await state(2, 'auth');
  await shot('senha');
  await page.fill('[data-testid=tile-2] [data-testid=password-input]', 'errada');
  await page.click('[data-testid=tile-2] [data-testid=auth-submit]');
  await page.waitForSelector('[data-testid=tile-2] .field-error');
  await page.fill('[data-testid=tile-2] [data-testid=password-input]', 'segredo-123');
  await page.click('[data-testid=tile-2] [data-testid=auth-submit]');
  await page.click('[data-testid=tile-add-3]');
  await page.fill('[data-testid=tile-id-3]', hosts[0].id);
  check(await page.isVisible('.tile-form .field-error'), 'the same computer cannot be added twice');
  await shot('adicionar');
  await page.fill('[data-testid=tile-id-3]', hosts[3].id);
  await page.click('[data-testid=tile-submit-3]');
  for (let i = 0; i < 4; i++) await state(i, 'streaming');
  const playing = async () => {
    const at = () => page.$$eval('.tile video', (vs) => vs.map((v) => (v.videoWidth > 0 ? v.getVideoPlaybackQuality().totalVideoFrames : 0)));
    await page.waitForFunction(() => [...document.querySelectorAll('.tile video')].filter((v) => v.videoWidth > 0).length === 4, null, { timeout: 15000 });
    const a = await at();
    await page.waitForTimeout(1500);
    const b = await at();
    return b.filter((n, i) => n > a[i]).length;
  };
  check((await playing()) === 4, 'four computers live at the same time');
  await shot('4-ao-vivo');
  const q = await H(0, () => ({ q: window.__host.quality, v: window.__host.viewport }));
  check(q.q.preset === 'auto' && q.q.fps === 10 && q.v.w > 300 && q.v.w < 1000, `small and light image in the wall (${JSON.stringify(q)})`);
  const input = ['mm', 'md', 'mu', 'kd', 'ku', 'wh'];
  await page.mouse.move(500, 300);
  await page.keyboard.press('KeyA');
  await page.waitForTimeout(300);
  for (let i = 0; i < 4; i++) check(!(await H(i, (t) => window.__host.received.some((m) => t.includes(m.t)), input)), `no mouse or keyboard goes to computer ${i + 1} from the wall`);

  // ampliar: mesma conexão, com controle; os outros três continuam
  await page.click('[data-testid=tile-open-1]');
  await page.waitForSelector('[data-testid=session-status][data-status=streaming]');
  await page.waitForFunction(() => document.querySelector('[data-testid=remote-video]')?.videoWidth > 0);
  await page.click('[data-testid=remote-stage]');
  await page.keyboard.press('KeyB');
  await page.waitForTimeout(600);
  await shot('ampliado');
  const big = await H(1, () => ({ fps: window.__host.quality.fps, w: window.__host.viewport.w, key: window.__host.received.some((m) => m.t === 'kd' && m.code === 'KeyB'), n: window.__host.events.filter((e) => e === 'incoming').length }));
  check(big.key && big.fps >= 24 && big.w > 1500 && big.n === 1, `enlarging controls through the same connection (${JSON.stringify(big)})`);
  for (const i of [0, 2, 3]) check(!(await H(i, (t) => window.__host.received.some((m) => t.includes(m.t)), input)), `computer ${i + 1} got nothing meanwhile`);
  await page.click('[data-testid=block-input-button]');
  await page.waitForSelector('[data-testid=block-input-button].alert');
  await page.click('[data-testid=back-to-wall]');
  await state(1, 'streaming');
  await page.waitForTimeout(400);
  const small = await H(1, () => ({ fps: window.__host.quality.fps, w: window.__host.viewport.w, block: window.__host.received.filter((m) => m.t === 'block_input').map((m) => m.on) }));
  check(small.fps === 10 && small.w < 1000 && `${small.block}` === 'true,false', `going back: light image and the remote mouse is free (${JSON.stringify(small)})`);
  check((await playing()) === 4, 'all four live after going back');

  // conectar pelo Início a quem já está no monitoramento só amplia
  await page.click('[data-testid=nav-home]');
  await page.fill('[data-testid=remote-id-input]', hosts[0].id);
  await page.click('[data-testid=connect-button]');
  await page.waitForSelector('[data-testid=session-status][data-status=streaming]');
  check((await H(0, () => window.__host.events.filter((e) => e === 'incoming').length)) === 1, 'connecting from Home reuses the wall connection');
  // encerrar pela tela ampliada volta à grade, sem reconectar
  await page.click('[data-testid=end-session]');
  await state(0, 'idle');
  check((await H(0, () => window.__host.ended)) != null, 'ending the enlarged one frees that computer');

  // atualização: espera o monitoramento; com a janela fechada, ele pausa e volta quando ela abre
  const inUse = () =>
    page.evaluate(async () => {
      const { platform } = await import('/src/platform/index.ts');
      const { checkForUpdate, autoInstall } = await import('/src/session/updater.ts');
      const { getApp, setApp } = await import('/src/store/app.ts');
      platform.checkUpdate = async () => ({ available: true, version: '99.0.0', download: async () => {}, install: async () => true });
      localStorage.removeItem('breakdesk.update.tried');
      await checkForUpdate();
      await new Promise((r) => setTimeout(r, 50));
      await autoInstall();
      const { phase } = getApp().update;
      setApp({ update: null });
      return phase === 'ready';
    });
  check(await inUse(), 'no update while monitoring');
  await page.evaluate(async () => {
    const { platform } = await import('/src/platform/index.ts');
    const real = Date.now;
    platform.isHidden = async () => !!window.__hidden;
    window.__hidden = true;
    Date.now = () => real() - 61_000; // fechada há um minuto
    await new Promise((r) => setTimeout(r, 1500));
    Date.now = real;
    await new Promise((r) => setTimeout(r, 1500));
  });
  await state(1, 'waiting', 3000);
  await state(3, 'idle', 3000);
  check(!(await inUse()), 'window closed: the wall pauses and the update installs');
  await page.evaluate(() => (window.__hidden = false));
  await state(1, 'streaming', 30000);
  await state(2, 'streaming', 30000);
  await page.click('[data-testid=tile-connect-3]');
  await state(3, 'streaming');
  check(true, 'opening the window brings the wall back');

  // queda: quem entrou com senha volta sozinho; quem entrou por aceite espera um clique
  const before = await H(3, () => window.__host.events.filter((e) => e === 'incoming').length);
  await H(1, () => window.__host.end('user'));
  await H(2, () => window.__host.end('ended'));
  await H(3, () => window.__host.end('ended'));
  await Promise.race([state(2, 'waiting'), state(2, 'streaming')]);
  await state(1, 'error');
  await state(3, 'error');
  await page.waitForTimeout(500);
  await shot('queda');
  await state(2, 'streaming', 40000);
  check((await H(3, () => window.__host.events.filter((e) => e === 'incoming').length)) === before, 'reconnects by itself only with a password');
  check(!!(await page.$('[data-testid=tile-1][data-state=error]')), 'never comes back when the other side ended on purpose');

  // os quadros ficam para a próxima vez; as senhas não
  const saved = await page.evaluate(() => JSON.stringify(localStorage));
  check(!saved.includes('segredo-123'), 'passwords are never saved');
  await page.click('[data-testid=tile-remove-3]');
  await page.waitForSelector('[data-testid=tile-add-3]');
  await H(2, () => (window.__host.ended = null));
  await page.click('[data-testid=tile-remove-2]');
  await page.waitForTimeout(500);
  check((await H(2, () => window.__host.ended)) != null, 'removing ends the session');
  await ctx.close();
}

async function run() {
  const browser = await chromium.launch();
  let failures = 0;
  const check = (cond, msg) => {
    if (cond) log('PASS', msg);
    else {
      failures++;
      log('FAIL', msg);
    }
  };

  const only = process.env.SCENARIOS?.split(',') ?? ['attended', 'password', 'restart', 'wall', 'usage'];
  if (only.includes('wall')) await wallScenario(browser, check);
  if (only.includes('usage')) {
    log('=== scenario usage');
    await usageScenario(browser, check, { fakeHost, server: SERVER, out: OUT });
  }
  for (const scenario of only.filter((s) => s !== 'wall' && s !== 'usage')) {
    log('=== scenario', scenario);
    const hostCtx = await browser.newContext();
    const hostPage = await hostCtx.newPage();
    hostPage.on('pageerror', (e) => log('HOST PAGEERROR', e.message));
    const hostId = await fakeHost(hostPage, SERVER, { password: scenario === 'password' ? 'segredo-123' : null });
    log('fake host id', hostId);

    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
    await ctx.addInitScript((server) => {
      if (!localStorage.getItem('breakdesk.web.settings.v1')) localStorage.setItem('breakdesk.web.settings.v1', JSON.stringify({ serverUrl: server }));
    }, SERVER);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => log('VIEWER PAGEERROR', e.message));
    page.on('console', (m) => m.type() === 'error' && log('VIEWER console.error', m.text()));
    await page.goto(APP);
    await page.waitForSelector('[data-testid=own-id]', { timeout: 15000 });
    const ownId = await page.getAttribute('[data-testid=own-id]', 'data-id');
    check(/^[1-9]\d{8}$/.test(ownId), `viewer registered with id ${ownId}`);
    await page.waitForSelector('[data-testid=connection-status][data-state=online]', { timeout: 15000 });
    check(true, 'signaling online');
    // A captura de verdade só existe no Windows (service/examples/prova.rs): aqui, só a tela.
    await page.evaluate(async () => {
      const { platform } = await import('/src/platform/index.ts');
      platform.captureKeys = (cb) => {
        const cap = (window.__cap = { cb, on: true });
        return () => (cap.on = false);
      };
    });

    // Atualização automática: baixa, instala sem clique e espera se o servidor deste PC estiver em uso.
    const updates = () =>
      page.evaluate(async () => {
        const { platform } = await import('/src/platform/index.ts');
        const { checkForUpdate, autoInstall } = await import('/src/session/updater.ts');
        const { getApp, setApp } = await import('/src/store/app.ts');
        const calls = [];
        let free = false;
        platform.checkUpdate = async () => ({ available: true, version: '99.0.0', download: async () => {}, install: async (auto) => (calls.push(auto), free) });
        localStorage.removeItem('breakdesk.update.tried');
        await checkForUpdate();
        await new Promise((r) => setTimeout(r, 50));
        const out = [];
        for (const f of [false, true]) {
          free = f;
          await autoInstall();
          out.push(getApp().update.phase);
        }
        setApp((s) => ({ update: { ...s.update, phase: 'ready' } }));
        await autoInstall(); // a mesma versão não fica tentando
        setApp({ update: null });
        return `${out} ${calls}`;
      });
    const idle = await updates();
    check(idle === 'ready,installing true,true', `update installs by itself when idle (${idle})`);

    await page.fill('[data-testid=remote-id-input]', hostId);
    await page.click('[data-testid=connect-button]');

    if (scenario === 'password') {
      // Sem seletor de modo: é o host quem pede a senha pelo canal cifrado.
      await page.waitForSelector('[data-testid=password-input]', { timeout: 20000 });
      check(true, 'host asked for the password');
      await page.fill('[data-testid=password-input]', 'errada');
      await page.click('[data-testid=auth-submit]');
      await page.waitForTimeout(800);
      check(await page.isVisible('[data-testid=password-input]'), 'wrong password keeps the prompt open');
      await page.fill('[data-testid=password-input]', 'segredo-123');
      await page.click('[data-testid=auth-submit]');
    }

    await page.waitForSelector('[data-testid=session-status][data-status=streaming]', { timeout: 20000 });
    check(true, 'session streaming');
    await page.waitForFunction(() => document.querySelector('[data-testid=remote-video]')?.videoWidth > 0, null, { timeout: 15000 });
    const vw = await page.evaluate(() => document.querySelector('[data-testid=remote-video]').videoWidth);
    check(vw > 0, `remote video decoding (${vw}px wide; sender adapts resolution)`);
    const answerOk = await hostPage.evaluate(() => window.__host.answerSigOk);
    check(answerOk === true, 'answer signature verified by host');

    if (scenario === 'attended') {
      // codec
      const codec = await page.evaluate(async () => null);
      void codec;
      // input
      const box = await page.locator('[data-testid=remote-stage]').boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.up();
      await page.keyboard.press('KeyA');
      await page.keyboard.press('Control+KeyC');
      await page.mouse.wheel(0, 300);
      await page.waitForTimeout(500);
      const rec = await hostPage.evaluate(() => window.__host.received);
      const mm = rec.filter((m) => m.t === 'mm');
      check(mm.length > 0 && mm.every((m) => m.x >= 0 && m.x <= 1 && m.y >= 0 && m.y <= 1), `mouse moves normalized (${mm.length})`);
      const centre = mm[mm.length - 1];
      check(centre && Math.abs(centre.x - 0.5) < 0.02 && Math.abs(centre.y - 0.5) < 0.02, `centre maps to ~0.5,0.5 (${centre && centre.x.toFixed(3)},${centre && centre.y.toFixed(3)})`);
      check(rec.some((m) => m.t === 'md' && m.b === 0) && rec.some((m) => m.t === 'mu' && m.b === 0), 'mouse down/up');
      check(rec.some((m) => m.t === 'kd' && m.code === 'KeyA') && rec.some((m) => m.t === 'ku' && m.code === 'KeyA'), 'key down/up');
      check(rec.some((m) => m.t === 'kd' && m.code === 'ControlLeft'), 'modifier keys');
      check(rec.some((m) => m.t === 'wh' && m.dy > 0), 'wheel');

      const during = await updates();
      check(during === 'ready,ready ', `never during a session (${during})`);

      // atalhos do Windows: a captura (simulada) manda a tecla ao host e segue o foco da tela
      const cap = await page.evaluate(() => window.__cap && window.__cap.on);
      check(cap === true, 'windows shortcuts captured while the remote screen has the focus');
      await page.evaluate(() => {
        for (const [c, d] of [['MetaLeft', true], ['KeyR', true], ['KeyR', false], ['MetaLeft', false]]) window.__cap.cb(c, d);
      });
      await page.click('[data-testid=stats-button]');
      await page.waitForTimeout(150);
      await page.keyboard.press('Control+KeyR');
      await page.click('[data-testid=stats-button]');
      await page.waitForTimeout(200);
      const keysSeen = (await hostPage.evaluate(() => window.__host.received)).filter((m) => m.t === 'kd' || m.t === 'ku').map((m) => m.t + m.code).join(' ');
      check(keysSeen.includes('kdMetaLeft kdKeyR kuKeyR kuMetaLeft'), 'Win+R reaches the host');
      check(keysSeen.endsWith('kdControlLeft kdKeyR kuKeyR kuControlLeft'), 'Ctrl+R reaches the host right after using the toolbar');
      await page.click('[data-testid=chat-button]');
      await page.waitForTimeout(200);
      check((await page.evaluate(() => window.__cap.on)) === false, 'typing in the chat gives the keyboard back');
      await page.click('[data-testid=chat-button]');
      check(rec.some((m) => m.t === 'viewport' && m.w > 0), 'viewport reported');
      check(rec.some((m) => m.t === 'quality'), 'quality sent after hello');

      // special combo
      await page.click('[data-testid=keys-button]');
      await page.click('text=Ctrl + Alt + Del');
      await page.waitForTimeout(200);
      const rec2 = await hostPage.evaluate(() => window.__host.received);
      check(rec2.some((m) => m.t === 'combo' && m.codes.join() === 'ControlLeft,AltLeft,Delete'), 'combo Ctrl+Alt+Del');

      // monitors
      await page.click('[data-testid=monitors-button]');
      await page.click('[data-testid=monitor-1]');
      await page.waitForTimeout(300);
      const rec3 = await hostPage.evaluate(() => window.__host.received);
      check(rec3.some((m) => m.t === 'monitor' && m.index === 1), 'monitor switch');

      // o monitor remoto aparece inteiro na janela, sem tela cheia, mesmo com imagem maior que ela
      const fits = () =>
        page.evaluate(() => {
          const s = document.querySelector('[data-testid=remote-stage]').getBoundingClientRect();
          const v = document.querySelector('[data-testid=remote-video]').getBoundingClientRect();
          return v.top >= s.top - 1 && v.bottom <= s.bottom + 1 && v.left >= s.left - 1 && v.right <= s.right + 1;
        });
      await page.setViewportSize({ width: 700, height: 340 });
      await page.waitForTimeout(400);
      check(await fits(), 'whole remote monitor visible in a small window');
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.click('[data-testid=view-button]');
      await page.click('[data-testid=view-actual]');
      await page.waitForTimeout(400);
      const shown = await page.evaluate(() => {
        const v = document.querySelector('[data-testid=remote-video]');
        return [Math.round(v.getBoundingClientRect().width * devicePixelRatio), v.videoWidth];
      });
      check(Math.abs(shown[0] - shown[1]) <= 1, `actual size: one to one (${shown})`);
      await page.click('[data-testid=view-button]');
      await page.click('[data-testid=view-fit]');
      check(await fits(), 'back to fit');
      // resolução do monitor remoto
      const pickMode = async (text) => {
        await page.click('[data-testid=view-button]');
        await page.click(`[data-testid=display-modes] >> text=${text}`);
        await page.waitForTimeout(200);
      };
      await pickMode('1366 × 768');
      await page.click('[data-testid=view-button]');
      await page.waitForTimeout(250);
      await page.screenshot({ path: path.join(OUT, 'e2e-view.png') });
      await page.click('[data-testid=view-button]');
      await pickMode('1920 × 1080');
      const sizes = (await hostPage.evaluate(() => window.__host.received)).filter((m) => m.t === 'display').map((m) => m.size ?? 'own');
      check(JSON.stringify(sizes) === '[[1366,768],"own"]', `remote resolution changed and restored (${JSON.stringify(sizes)})`);

      // volume do computador remoto
      await page.click('[data-testid=sound-button]');
      await page.fill('[data-testid=volume-slider]', '30');
      await page.waitForTimeout(300);
      await page.click('[data-testid=mute-button]');
      await page.waitForTimeout(900);
      const vols = (await hostPage.evaluate(() => window.__host.received)).filter((m) => m.t === 'volume');
      check(vols.some((m) => m.level === 30) && vols.some((m) => m.muted === true), 'remote volume and mute');
      await page.screenshot({ path: path.join(OUT, 'e2e-sound.png') });
      await page.click('[data-testid=sound-button]');

      // bloqueio do mouse e teclado remotos
      const blockBtn = page.locator('[data-testid=block-input-button]');
      await blockBtn.click();
      await page.waitForSelector('[data-testid=block-input-button][aria-pressed=true]', { timeout: 3000 });
      check(true, 'remote input blocked');
      await page.screenshot({ path: path.join(OUT, 'e2e-blocked.png') });
      await blockBtn.click();
      await page.waitForSelector('[data-testid=block-input-button][aria-pressed=false]', { timeout: 3000 });
      const blocks = (await hostPage.evaluate(() => window.__host.received)).filter((m) => m.t === 'block_input').map((m) => m.on);
      check(blocks.join() === 'true,false', `block and unblock sent (${blocks})`);
      await blockBtn.click();
      await page.waitForSelector('[data-testid=block-input-button][aria-pressed=true]', { timeout: 3000 });
      await hostPage.evaluate(() => window.__host.localRelease());
      await page.waitForSelector('[data-testid=block-input-button][aria-pressed=false]:disabled', { timeout: 3000 });
      check(true, 'local user release disables the block');

      // chat
      await page.click('[data-testid=chat-button]');
      await page.fill('[data-testid=chat-input]', 'olá host');
      await page.click('[data-testid=chat-send]');
      await page.waitForSelector('[data-testid=chat-msg-peer]:has-text("eco: olá host")', { timeout: 5000 });
      check(true, 'chat round trip');

      // files
      await page.click('[data-testid=files-button]');
      await page.waitForSelector('[data-testid=remote-entry][data-name="relatorio.txt"]', { timeout: 8000 });
      check(true, 'remote listing');
      const tmp = path.join(OUT, 'upload-test.bin');
      fs.writeFileSync(tmp, Buffer.alloc(300_000, 7));
      await page.setInputFiles('[data-testid=upload-input]', tmp);
      await page.waitForSelector('[data-testid=transfer-item][data-state=done]', { timeout: 15000 });
      const up = await hostPage.evaluate(() => window.__host.uploads);
      const total = Object.values(up).reduce((a, b) => a + b, 0);
      check(total === 300_000, `upload bytes received by host (${total})`);
      const putMsg = (await hostPage.evaluate(() => window.__host.files)).find((m) => m.op === 'put');
      check(putMsg && putMsg.relPath === 'upload-test.bin' && putMsg.size === 300000, 'put header');
      const dlPromise = page.waitForEvent('download', { timeout: 10000 });
      await page.locator('[data-testid=remote-entry][data-name="relatorio.txt"] [data-testid=download-entry]').click({ force: true });
      const dl = await dlPromise;
      const dlPath = await dl.path();
      const size = fs.statSync(dlPath).size;
      check(size === 40000 && dl.suggestedFilename() === 'relatorio.txt', `download received (${size} bytes, ${dl.suggestedFilename()})`);

      // stats / quality
      await page.waitForFunction(() => Number(document.querySelector('[data-testid=quality-indicator]')?.dataset.level) > 0, null, { timeout: 8000 });
      const route = await page.getAttribute('[data-testid=quality-indicator]', 'data-route');
      check(route === 'p2p', `route detected (${route})`);
      await page.click('[data-testid=stats-button]');
      await page.waitForTimeout(1200);
      await page.screenshot({ path: path.join(OUT, 'e2e-session.png') });
    }

    if (scenario === 'restart') {
      await page.click('[data-testid=keys-button]');
      await page.waitForSelector('[data-testid=restart-button]:not(:disabled)', { timeout: 5000 });
      await page.screenshot({ path: path.join(OUT, 'e2e-restart-menu.png') });
      await page.click('[data-testid=restart-button]');
      await page.waitForSelector('[data-testid=restart-modal]');
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(OUT, 'e2e-restart-confirm.png') });
      await page.click('[data-testid=restart-confirm]');
      await page.waitForSelector('[data-testid=comeback-modal]', { timeout: 5000 });
      check(true, 'waits for the computer that is restarting');
      await page.waitForTimeout(1500);
      await page.screenshot({ path: path.join(OUT, 'e2e-restarting.png') });
      await hostPage.waitForFunction(() => window.__host.refused >= 1, null, { timeout: 45000 });
      check(!(await page.isVisible('[data-testid=outgoing-modal]')), 'a refused attempt is retried quietly');
      await hostPage.evaluate(() => (window.__host.down = false));
      await page.waitForSelector('[data-testid=session-status][data-status=streaming]', { timeout: 30000 });
      check(!(await page.isVisible('[data-testid=password-input]')), 'came back by itself, without a password');
      await page.waitForTimeout(1500);
      check(!(await page.isVisible('[data-testid=comeback-modal]')), 'waiting screen gone');
    }

    await page.click('[data-testid=end-session]');
    await page.waitForSelector('[data-testid=own-id]', { timeout: 8000 });
    await hostPage.waitForFunction(() => window.__host.ended, null, { timeout: 8000 });
    const reason = await hostPage.evaluate(() => window.__host.ended);
    check(reason === 'peer_ended' || reason === 'user', `host notified of end (${reason})`);

    if (scenario === 'attended') {
      await page.click('[data-testid=nav-history]');
      await page.waitForSelector('[data-testid=sessions-table] tbody tr', { timeout: 8000 });
      const rows = await page.locator('[data-testid=sessions-table] tbody tr').count();
      check(rows >= 1, `history shows ${rows} session(s)`);
      await page.screenshot({ path: path.join(OUT, 'e2e-history.png') });
      await page.click('[data-testid=nav-home]');
      await page.waitForSelector(`[data-testid=recent-${hostId}]`, { timeout: 5000 });
      check(true, 'recent device listed');
    }
    await ctx.close();
    await hostCtx.close();
  }

  // Rejection / not found
  {
    const ctx = await browser.newContext();
    await ctx.addInitScript((server) => localStorage.setItem('breakdesk.web.settings.v1', JSON.stringify({ serverUrl: server })), SERVER);
    const page = await ctx.newPage();
    await page.goto(APP);
    await page.waitForSelector('[data-testid=connection-status][data-state=online]', { timeout: 15000 });
    await page.fill('[data-testid=remote-id-input]', '199999999');
    await page.click('[data-testid=connect-button]');
    await page.waitForSelector('[data-testid=outgoing-status][data-status=error]', { timeout: 8000 });
    const txt = await page.textContent('.modal-sub');
    check(/encontrado|offline/i.test(txt), `unknown id error shown: "${txt}"`);
    await ctx.close();
  }

  // Offline server: graceful
  {
    const ctx = await browser.newContext();
    await ctx.addInitScript(() => localStorage.setItem('breakdesk.web.settings.v1', JSON.stringify({ serverUrl: 'http://127.0.0.1:9' })));
    const page = await ctx.newPage();
    await page.goto(APP);
    await page.waitForSelector('[data-testid=retry-server]', { timeout: 8000 });
    check(true, 'offline banner with retry');
    await page.screenshot({ path: path.join(OUT, 'e2e-offline.png') });
    await ctx.close();
  }

  await browser.close();
  log(failures === 0 ? 'ALL PASSED' : `${failures} FAILURE(S)`);
  process.exit(failures ? 1 : 0);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
