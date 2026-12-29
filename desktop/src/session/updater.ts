// Atualização automática: procura, baixa em segundo plano e instala sozinha quando ninguém está usando
// o BreakDesk. Nunca durante uma sessão. Sem o serviço do Windows, instalar continua sendo um clique.
import { t } from '../i18n';
import { platform } from '../platform';
import type { UpdateInfo } from '../platform/types';
import { getApp, notify, setApp, toast } from '../store/app';

const FIRST_CHECK_MS = 15_000;
const EVERY_MS = 5 * 60_000;
const INSTALL_CHECK_MS = 20_000;
/** Tempo sem ninguém mexer na janela para atualizar sozinho. */
const UNTOUCHED_MS = 60_000;
/** Uma versão que não instalou só é tentada de novo depois disso. */
const RETRY_MS = 6 * 3_600_000;
const TRIED_KEY = 'breakdesk.update.tried';
const INSTALL_MS = 180_000;

let info: UpdateInfo | null = null;
let busy = false;

const inSession = () => !!getApp().host || !!getApp().viewer || getApp().wall.some((s) => s?.sessionId);

let touchedAt = 0;

const inUse = () => {
  const s = getApp();
  return inSession() || !!s.outgoing || !!s.comeback || s.incoming.length > 0 || (document.hasFocus() && Date.now() - touchedAt < UNTOUCHED_MS);
};

function triedLately(version: string): boolean {
  try {
    const t = JSON.parse(localStorage.getItem(TRIED_KEY) ?? 'null') as { version: string; at: number } | null;
    return t?.version === version && Date.now() - t.at < RETRY_MS;
  } catch {
    return false;
  }
}

/** Instala sozinho a versão já baixada, se ninguém estiver usando. */
export async function autoInstall(): Promise<void> {
  const u = getApp().update;
  if (u?.phase !== 'ready' || !info?.install || !getApp().settings.autoUpdate || inUse() || triedLately(u.version)) return;
  setApp({ update: { ...u, phase: 'installing' } });
  // Gravado antes: o instalador fecha o app a qualquer momento.
  localStorage.setItem(TRIED_KEY, JSON.stringify({ version: u.version, at: Date.now() }));
  const ready = () => setApp({ update: { ...u, phase: 'ready' } });
  try {
    if (await info.install(true)) setTimeout(ready, INSTALL_MS);
    else {
      localStorage.removeItem(TRIED_KEY); // servidor em uso: tenta de novo daqui a pouco
      ready();
    }
  } catch (e) {
    platform.log?.('info', `atualização automática ${u.version}: ${String(e)}`);
    ready();
  }
}

/** Devolve a versão nova encontrada, ou null. Lança erro se não conseguir consultar. */
export async function checkForUpdate(): Promise<string | null> {
  const cur = getApp().update;
  if (busy || cur) return cur?.version ?? null;
  busy = true;
  try {
    const found = await platform.checkUpdate();
    if (!found.available || !found.version || !found.download) return null;
    info = found;
    const { version, notes } = found;
    setApp({ update: { version, notes, phase: 'downloading', progress: 0 } });
    found.download((progress) => setApp((s) => (s.update ? { update: { ...s.update, progress } } : {}))).then(
      () => {
        setApp({ update: { version, notes, phase: 'ready', progress: 1 } });
        notify('info', t.update.ready(version), t.update.readyHint, { toast: false });
        platform.notify(t.update.ready(version), t.update.readyHint);
      },
      (e) => {
        platform.log?.('warn', `atualização ${version}: ${String(e)}`);
        setApp({ update: null }); // tenta de novo na próxima verificação
      },
    );
    return version;
  } finally {
    busy = false;
  }
}

export async function installUpdate(): Promise<void> {
  const u = getApp().update;
  if (!u || u.phase !== 'ready' || !info?.install) return;
  if (inSession()) return toast('warning', t.update.inSession);
  setApp({ update: { ...u, phase: 'installing' } });
  try {
    await info.install(false);
    // O instalador fecha o app. Se ele continuar aberto, algo impediu a instalação.
    setTimeout(() => failed('o instalador não terminou', t.update.failed), INSTALL_MS);
  } catch (e) {
    failed(String(e), t.update.refused);
  }
  function failed(reason: string, text: string) {
    platform.log?.('warn', `instalar ${u!.version}: ${reason}`);
    setApp({ update: { ...u!, phase: 'ready' } });
    toast('warning', text);
  }
}

export function startAutoUpdate(): void {
  if (platform.kind !== 'tauri') return;
  const tick = () => {
    if (!getApp().settings.autoUpdate || inSession()) return;
    checkForUpdate().catch((e) => platform.log?.('info', `verificar atualização: ${String(e)}`));
  };
  setTimeout(tick, FIRST_CHECK_MS);
  setInterval(tick, EVERY_MS);
  for (const e of ['pointerdown', 'pointermove', 'keydown', 'wheel']) window.addEventListener(e, () => (touchedAt = Date.now()), { passive: true });
  setInterval(() => void autoInstall(), INSTALL_CHECK_MS);
}
