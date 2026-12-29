// Tempo de uso: um computador com registro, um desligado, um sem permissão e um desatualizado.
const path = require('path');

const APP = 'http://localhost:1420';

/**
 * Resposta do computador simulado. Roda dentro da página dele.
 * `opts.usage`: 'old' não responde; 'password' recusa; true/false: registro ligado ou não.
 */
function answerUsage(m, opts) {
  if (opts.usage === 'old') return null;
  if (opts.usage === 'password') return { t: 'usage', reason: 'password' };
  if (m.t === 'track_usage') opts.usage = m.on;
  const programs = [
    ['chrome.exe', 'Google Chrome'],
    ['excel.exe', 'Microsoft Excel'],
    ['whatsapp.exe', 'WhatsApp'],
    ['explorer.exe', 'Área de trabalho e pastas'],
    ['outlook.exe', 'Microsoft Outlook'],
    ['winword.exe', 'Microsoft Word'],
    ['spotify.exe', 'Spotify'],
    ['acrord32.exe', 'Adobe Acrobat'],
    ['notepad.exe', 'Bloco de Notas'],
    ['', ''],
  ];
  const end = Date.parse((m.until ?? '2026-12-29') + 'T12:00:00Z');
  const days = [6, 5, 4, 3, 2, 1, 0].map((back) => {
    const date = new Date(end - back * 86400000);
    const day = date.toISOString().slice(0, 10);
    const off = !opts.history || date.getUTCDay() === 0 || date.getUTCDay() === 6;
    const factor = 0.7 + ((date.getUTCDate() * 7) % 10) / 33;
    const hours = Array.from({ length: 24 }, (_, h) => {
      if (off || h < 8 || h > 17) return 0;
      return Math.round((h === 12 ? 600 : 2300 + ((h * 37) % 11) * 110) * factor);
    });
    const active = hours.reduce((a, b) => a + b, 0);
    let left = active;
    const apps = programs.map(([exe, name], i) => {
      const secs = i === programs.length - 1 ? left : Math.round(left * 0.42);
      left -= secs;
      return { exe, name, secs };
    });
    const on = [
      [482, 721],
      [779, 1085],
    ];
    return { day, active, idle: off ? 0 : 5400, hours, apps: off ? [] : apps, on: off ? [] : on };
  });
  return { t: 'usage', report: { tracking: opts.usage, today: '2026-12-29', days } };
}

async function usageScenario(browser, check, { fakeHost, server, out }) {
  const pcs = [
    { name: 'RECEPCAO', usage: true, history: true },
    { name: 'FINANCEIRO', usage: false },
    { name: 'ESTOQUE', usage: 'password' },
    { name: 'VENDAS', usage: 'old' },
  ];
  const hosts = [];
  for (const pc of pcs) {
    const page = await (await browser.newContext()).newPage();
    hosts.push({ page, id: await fakeHost(page, server, { ...pc, password: 'segredo-123' }) });
  }
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 800 }, deviceScaleFactor: 2, colorScheme: 'dark' });
  await ctx.addInitScript((serverUrl) => localStorage.setItem('breakdesk.web.settings.v1', JSON.stringify({ serverUrl, theme: 'dark' })), server);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => check(false, 'viewer page error: ' + e.message));
  const at = (id) => `[data-testid="${id}"]`;
  const shot = (n) => page.screenshot({ path: path.join(out, 'usage-' + n + '.png') });
  const text = (id) => page.textContent(at(id));
  const problem = (word) =>
    page.waitForFunction((w) => (document.querySelector('[data-testid=usage-problem]')?.textContent ?? '').includes(w), word, { timeout: 12000 });

  await page.goto(APP);
  await page.waitForSelector('[data-testid=connection-status][data-state=online]', { timeout: 15000 });
  await page.click(at('nav-monitor'));
  for (let i = 0; i < 4; i++) {
    await page.click(at('tile-add-' + i));
    await page.fill(at('tile-id-' + i), hosts[i].id);
    await page.fill(at('tile-password-' + i), 'segredo-123');
    await page.click(at('tile-submit-' + i));
  }
  for (let i = 0; i < 4; i++) await page.waitForSelector(`[data-testid=tile-${i}][data-state=streaming]`, { timeout: 20000 });

  await page.click('[data-testid=monitor-tab] button:nth-child(2)');
  await page.waitForSelector(at('usage-body'));
  check((await text('usage-on')) === '08:02' && (await text('usage-off')) === 'Ligado', 'today: when it was turned on, and that it is on now');
  const today = await text('usage-active');
  check(today.includes(' h'), `time in use today (${today})`);
  check((await page.$$(at('usage-app'))).length === 8, 'the most used programs, the rest on demand');
  await page.waitForTimeout(500);
  await shot('hoje');
  await page.click(at('usage-day-2026-12-28'));
  check((await text('usage-off')) === '18:05' && (await text('usage-active')) !== today, 'another day: other numbers, and when it was turned off');
  await page.hover('.usage-col:nth-child(4)');
  await shot('ontem');
  await page.click(at('usage-earlier'));
  await page.waitForSelector(at('usage-day-2026-12-22'));
  check(await page.isHidden(at('usage-day-2026-12-29')), 'previous week');

  await page.click(at('usage-pc-1'));
  await page.waitForSelector(at('usage-turn-on'));
  await shot('desligado');
  await page.click(at('usage-turn-on'));
  await page.waitForSelector(at('usage-body'));
  check(await hosts[1].page.evaluate(() => window.__host.received.some((m) => m.t === 'track_usage' && m.on)), 'turning the record on reaches the computer');

  await page.click(at('usage-pc-2'));
  await problem('senha permanente');
  check(true, 'without the permanent password, it says what to do');
  await page.click(at('usage-pc-3'));
  await problem('Atualize');
  check(true, 'an old version is told apart');

  await page.evaluate(async () => (await import('/src/store/app.ts')).setApp({ tracking: true }));
  await page.waitForSelector(at('tracking-notice'));
  check(true, 'whoever uses a recorded computer sees the notice');
  await page.click(at('usage-pc-0'));
  await page.waitForSelector(at('usage-body'));
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  await page.waitForTimeout(500);
  await shot('aviso-claro');
  await page.setViewportSize({ width: 960, height: 640 });
  await page.waitForTimeout(300);
  await shot('pequena');
  for (const h of hosts) await h.page.context().close();
  await ctx.close();
}

module.exports = { answerUsage, usageScenario };
