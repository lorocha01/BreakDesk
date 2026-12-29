// Volta sozinho ao computador remoto depois que ele reinicia, ou quando alguém entra no Windows
// (a sessão da tela de login termina e o aplicativo assume). O bilhete vale uma vez, só para este
// computador, por 30 minutos (docs/SERVICO.md).
import { t } from '../i18n';
import { getApp, notify, setApp, type ViewerState } from '../store/app';
import type { controller } from './controller';

const TICK_MS = 1000;
/** Tempo para o Windows de lá realmente cair, e para o aplicativo abrir depois do login. */
const FIRST_TRY_MS = { restart: 25_000, login: 5_000 };
/** O servidor aceita 10 pedidos por minuto. */
const RETRY_MS = 8_000;
const ANSWER_MS = 30_000;
const GIVE_UP_MS = 20 * 60_000;

/** Fins de sessão que não são escolha de ninguém. */
export const LOST = ['handover', 'restarting', 'peer_lost', 'connection_failed', 'ended', 'peer_ended', 'replaced'];

export class Comeback {
  private ticket: { targetId: string; value: string } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTry = 0;

  constructor(private app: Pick<typeof controller, 'connect' | 'cancelOutgoing' | 'endViewer'>) {}

  onTicket(value: string, after: 'restart' | 'login'): void {
    const v = getApp().viewer;
    if (!v) return;
    this.ticket = { targetId: v.peer.deviceId, value };
    if (after === 'restart') this.app.endViewer('restarting');
  }

  /** A sessão terminou. Devolve true se vai voltar sozinho. */
  onViewerEnded(v: ViewerState, reason: string): boolean {
    if (this.ticket?.targetId !== v.peer.deviceId || !LOST.includes(reason)) {
      this.forget();
      return false;
    }
    if (!getApp().comeback) {
      this.start(v, reason === 'restarting' ? 'restart' : 'login');
    }
    return true;
  }

  private start(v: ViewerState, after: 'restart' | 'login') {
    const now = Date.now();
    this.lastTry = now + FIRST_TRY_MS[after] - RETRY_MS;
    setApp({
      comeback: { targetId: v.peer.deviceId, name: v.hostName || v.peer.name || v.peer.deviceId, after, startedAt: now, failed: false },
    });
    this.timer ??= setInterval(() => this.tick(), TICK_MS);
  }

  /** Para de tentar e esquece o bilhete. */
  forget(): void {
    this.stop();
    this.ticket = null;
  }

  private stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (getApp().comeback) setApp({ comeback: null });
  }

  cancel(): void {
    this.forget();
    this.app.cancelOutgoing();
  }

  private tick() {
    const { comeback, viewer, outgoing, conn } = getApp();
    if (!comeback || !this.ticket) return this.stop();
    if (viewer) {
      if (viewer.peer.deviceId !== comeback.targetId) return this.forget();
      // Pronto; ou o bilhete não vale mais, e a tela pede a senha como em qualquer conexão.
      if (viewer.status === 'streaming') {
        notify('success', t.comeback.back(comeback.name));
        this.stop();
        // Usado. Na tela de login chega outro, para quando o aplicativo assumir.
        if (!viewer.loginScreen) this.ticket = null;
      } else if (viewer.status === 'auth') this.forget();
      return;
    }
    const now = Date.now();
    if (now - comeback.startedAt > GIVE_UP_MS) {
      this.app.cancelOutgoing();
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      this.ticket = null;
      return setApp({ comeback: { ...comeback, failed: true } });
    }
    if (outgoing) {
      const waiting = outgoing.status === 'sending' || outgoing.status === 'pending';
      if (!waiting || now - this.lastTry > ANSWER_MS) this.app.cancelOutgoing();
      return;
    }
    if (conn !== 'online' || now - this.lastTry < RETRY_MS) return;
    this.lastTry = now;
    this.app.connect(comeback.targetId, this.ticket.value);
  }
}
