// Atualização automática: procura, baixa em segundo plano e avisa quando está pronta.
// Instalar é sempre um clique e nunca durante uma sessão.
import { t } from '../i18n';
import { platform } from '../platform';
import type { UpdateInfo } from '../platform/types';
import { getApp, notify, setApp, toast } from '../store/app';

const FIRST_CHECK_MS = 15_000;
const EVERY_MS = 30 * 60_000;
const INSTALL_MS = 180_000;

let info: UpdateInfo | null = null;
let busy = false;

const inSession = () => !!getApp().host || !!getApp().viewer;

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
    await info.install();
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
}
