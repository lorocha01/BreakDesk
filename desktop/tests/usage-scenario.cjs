// Tempo de uso: um computador com registro, um desligado, um sem permissão e um desatualizado.
const fs = require('fs');
const path = require('path');

const APP = 'http://localhost:1420';

/**
 * Resposta do computador simulado. Roda dentro da página dele.
 * `opts.blocked`: sites bloqueados; ausente numa versão que ainda não bloqueia.
 * `opts.sites`: ausente numa versão que ainda não registra sites.
 * `opts.usage`: 'old' não responde; 'password' recusa; true/false: registro ligado ou não.
 */
function answerUsage(m, opts) {
  if (opts.usage === 'old') return null;
  if (opts.usage === 'password') return { t: 'usage', reason: 'password' };
  if (m.t === 'track_usage') opts.usage = m.on;
  if (m.t === 'track_sites') opts.sites = m.on;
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
    // Quase todo o tempo do navegador em sites; o resto é janela anônima ou página do próprio navegador.
    let web = Math.round(apps[0].secs * 0.8);
    if (opts.sites && web) apps[0].in_sites = web;
    const names = 'docs.google.com youtube.com sistema.empresa.com.br mail.google.com instagram.com netflix.com web.whatsapp.com g1.globo.com 192.168.0.10'.split(' ');
    const sites = [...names, ''].map((site, i) => {
      const secs = i === names.length ? web : Math.round(web * 0.4);
      web -= secs;
      return { site, secs };
    });
    const on = [
      [482, 721],
      [779, 1085],
    ];
    return { day, active, idle: off ? 0 : 5400, hours, apps: off ? [] : apps, ...(opts.sites && !off ? { sites } : {}), on: off ? [] : on };
  });
  return { t: 'usage', report: { tracking: opts.usage, sites: opts.sites, today: '2026-12-29', days } };
}

async function usageScenario(browser, check, { fakeHost, server, out }) {
  const pcs = [
    { name: 'RECEPCAO', usage: true, history: true, sites: false, blocked: [] },
    { name: 'FINANCEIRO', usage: false, blocked: ['tiktok.com'] },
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

  // produtividade: sugestões, escolha própria e prejuízo
  const minutes = (s) => {
    const m = /^(?:(\d+) h)?\s*(?:(\d+) min)?$/.exec(s);
    return Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0);
  };
  const percent = async () => Number((await text('usage-productive')).replace('%', ''));
  const before = await percent();
  const parts = await Promise.all(['work', 'neutral', 'waste'].map(async (k) => minutes(await text('split-' + k))));
  check(Math.abs(parts[0] + parts[1] + parts[2] - minutes(today)) <= 2, `work, neutral and distraction add up to the time in use (${parts})`);
  check(Math.abs((parts[0] / minutes(today)) * 100 - before) <= 1 && before > 0, `suggested programs already count (${before}%)`);
  await page.selectOption(at('kind-chrome.exe'), 'work');
  check((await percent()) > before + 30, 'marking the browser as work raises the percentage');
  await page.selectOption(at('kind-chrome.exe'), 'neutral');
  await page.selectOption(at('kind-whatsapp.exe'), 'waste');
  await page.fill(at('rate-' + hosts[0].id), '37,50');
  await page.keyboard.press('Enter');
  const reais = (s) => Number(s.replace(/[^\d,]/g, '').replace(',', '.'));
  const cost = reais(await text('day-loss'));
  const waste = minutes(await text('split-waste'));
  check(Math.abs(cost - (waste / 60) * 37.5) < 0.7, `cost of the distraction (${waste} min at R$ 37,50: ${cost})`);
  await page.check(at('count-idle'));
  check(Math.abs(reais(await text('day-loss')) - cost - 1.5 * 37.5) < 0.02, 'counting 1h30 of idle time adds its cost');
  await page.uncheck(at('count-idle'));
  await page.waitForTimeout(500);
  await shot('hoje');

  // sites: desligados de fábrica, e valem no lugar da marcação do navegador
  check((await text('usage-sites')).includes('Janelas anônimas ficam de fora') && !(await page.isVisible(at('usage-site'))), 'sites start off, and it says what would be recorded');
  await shot('sites-desligado');
  await page.click(at('sites-toggle'));
  await page.waitForSelector(at('usage-site'));
  check(await hosts[0].page.evaluate(() => window.__host.received.some((m) => m.t === 'track_sites' && m.on)), 'turning the sites on reaches the computer');
  check((await page.$$(at('usage-site'))).length === 8 && (await text('usage-active')) === today, 'the most visited sites; the time in use stays the same');
  const added = async () => (await Promise.all(['work', 'neutral', 'waste'].map(async (k) => minutes(await text('split-' + k))))).reduce((a, b) => a + b, 0);
  check(Math.abs((await added()) - minutes(today)) <= 2, 'a site is not counted twice, in it and in the browser');
  check((await page.inputValue(at('site-kind-docs.google.com'))) === 'work' && (await page.inputValue(at('site-kind-youtube.com'))) === 'neutral', 'only clear cases come suggested');
  const wasted = minutes(await text('split-waste'));
  await page.selectOption(at('site-kind-youtube.com'), 'waste');
  const youtube = minutes(await page.textContent('[data-testid=usage-site]:nth-child(2) .usage-app-time'));
  check(Math.abs(minutes(await text('split-waste')) - wasted - youtube) <= 1, `marking a site moves its time (${youtube} min)`);
  await page.locator(at('usage-sites')).scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await shot('sites');

  // bloqueio: pela lista de acessados, digitando, e em todos
  const blocked = (i) => hosts[i].page.evaluate(() => window.__host.received.filter((m) => m.t === 'blocked_sites').at(-1));
  const waitSites = (n) => page.waitForFunction((n) => document.querySelectorAll('[data-testid=blocked-site]').length === n, n);
  await page.click(at('block-youtube.com'));
  await page.waitForSelector(at('is-blocked-youtube.com'));
  check((await blocked(0)).block.join() === 'youtube.com' && !(await blocked(1)), 'blocking from the list, only on that computer');
  await page.fill(at('blocked-input'), 'com.br');
  await page.click(at('blocked-add'));
  check((await text('blocked-sites')).includes('não é o endereço de um site'), 'half of the internet is not a site');
  await page.check(at('blocked-everywhere'));
  await page.fill(at('blocked-input'), 'https://www.Google.com/search?q=x');
  await page.keyboard.press('Enter');
  await waitSites(2);
  await page.waitForFunction(() => document.body.textContent.includes('Não mudou em:'));
  const said = await page.textContent('body');
  check((await blocked(1)).block.join() === 'google.com' && /Em 2 computadores/.test(said) && /ESTOQUE \(atualize/.test(said) && /VENDAS \(atualize/.test(said), 'on all of them, saying where it did not work');
  check((await page.isVisible(at('is-blocked-mail.google.com'))) && (await page.isVisible(at('block-instagram.com'))), 'what is inside a blocked site shows as blocked');
  await page.uncheck(at('blocked-everywhere'));
  await page.locator(at('blocked-sites')).scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await shot('bloqueio');
  await page.click(at('blocked-allow-google.com'));
  await waitSites(1);
  check((await blocked(0)).allow.join() === 'google.com' && (await blocked(1)).block, 'unblocking, only on that computer');
  await page.click(at('usage-day-2026-12-28'));
  check((await text('usage-off')) === '18:05' && (await text('usage-active')) !== today, 'another day: other numbers, and when it was turned off');
  await page.hover('.usage-col:nth-child(4)');
  await shot('ontem');
  await page.click(at('usage-earlier'));
  await page.waitForSelector(at('usage-day-2026-12-22'));
  check(await page.isHidden(at('usage-day-2026-12-29')), 'previous week');

  await page.click('[data-testid=monitor-tab] button:nth-child(3)');
  await page.waitForFunction(() => /FINANCEIRO.*não está sendo registrado/.test(document.querySelector('[data-testid=report]').textContent));
  check(true, 'the report says who is not being recorded');
  await page.click('[data-testid=monitor-tab] button:nth-child(2)');
  await page.click(at('usage-pc-1'));
  await page.waitForSelector(at('usage-turn-on'));
  await waitSites(2);
  check((await text('blocked-sites')).includes('tiktok.com'), 'blocking does not depend on the record');
  await shot('desligado');
  await page.click(at('usage-turn-on'));
  await page.waitForSelector(at('usage-body'));
  check((await text('usage-sites')).includes('Atualize') && !(await page.isVisible(at('sites-toggle'))), 'a version without sites is told apart');
  check(await hosts[1].page.evaluate(() => window.__host.received.some((m) => m.t === 'track_usage' && m.on)), 'turning the record on reaches the computer');

  await page.click(at('usage-pc-2'));
  await problem('senha permanente');
  check(true, 'without the permanent password, it says what to do');
  await page.click(at('usage-pc-3'));
  await problem('Atualize');
  check(true, 'an old version is told apart');

  // relatório de todos, e a planilha
  await page.click('[data-testid=monitor-tab] button:nth-child(3)');
  await page.waitForSelector(at('report-row-' + hosts[0].id));
  await page.waitForSelector('[data-testid=report-download]:enabled', { timeout: 20000 });
  check((await page.$$('.report-problem')).length === 2, 'computers without data say why');
  await page.fill(at('rate-' + hosts[1].id), '20');
  await page.keyboard.press('Enter');
  check((await page.isVisible(at('report-total'))) && (await page.inputValue(at('rate-' + hosts[0].id))).includes('37,50'), 'total of the computers, with the rate already given');
  await shot('relatorio');
  await page.click('[data-testid=report-period] button:nth-child(2)');
  await page.waitForSelector('[data-testid=report-download]:enabled', { timeout: 20000 });
  const [file] = await Promise.all([page.waitForEvent('download'), page.click(at('report-download'))]);
  const csv = fs.readFileSync(await file.path(), 'utf8');
  const lines = csv.trim().split('\r\n').map((l) => l.split(';'));
  const own = lines.filter((l) => l[0] === 'RECEPCAO');
  const num = (v) => Number(v.replace(',', '.'));
  const sum = (i) => own.slice(0, -1).reduce((a, l) => a + num(l[i]), 0);
  const total = own[own.length - 1];
  check(csv.startsWith('\ufeff') && lines.every((l) => l.length === 11), `spreadsheet for Excel (${file.suggestedFilename()})`);
  check(own.length === 23 && own[0][1] === '30/11/2026' && own[21][1] === '29/12/2026', `30 days, only the ones with use (${own.length - 1})`);
  check([2, 3, 4, 5, 6, 10].every((i) => Math.abs(sum(i) - num(total[i])) < 0.2), `the days add up to the total (${total.join(' | ')})`);
  await page.click('[data-testid=report-period] button:nth-child(3)');
  await page.waitForFunction(() => document.querySelector('[data-testid=report]').textContent.includes('01/11/2026 a 30/11/2026'));
  check(true, 'last month');
  await page.click('[data-testid=monitor-tab] button:nth-child(2)');

  await page.evaluate(async () => (await import('/src/store/app.ts')).setApp({ tracking: true, trackingSites: true }));
  await page.waitForSelector(at('tracking-notice'));
  check((await text('tracking-notice')).includes('sites'), 'whoever uses a recorded computer sees the notice');
  await page.click(at('usage-pc-0'));
  await page.waitForSelector(at('usage-body'));
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  await page.waitForTimeout(500);
  await shot('aviso-claro');
  await page.setViewportSize({ width: 960, height: 640 });
  await page.waitForTimeout(300);
  await shot('pequena');
  await page.click('[data-testid=monitor-tab] button:nth-child(3)');
  await page.waitForSelector('[data-testid=report-download]:enabled', { timeout: 20000 });
  await shot('relatorio-pequeno');
  for (const h of hosts) await h.page.context().close();
  await ctx.close();
}

module.exports = { answerUsage, usageScenario };
