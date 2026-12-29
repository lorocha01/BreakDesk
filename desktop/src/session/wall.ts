// Monitoramento: até quatro computadores ao vivo ao mesmo tempo, em imagem pequena e sem controle.
// Ampliar entrega a mesma conexão à tela de sessão (AppState.viewer), que controla; voltar a devolve.
// As senhas ficam só na memória, para reconectar sozinho quando a ligação cai.
import type { BlockChange, ServerMessage, SessionStartedPayload, Track } from '../net/protocol';
import { t } from '../i18n';
import { digitsOnly, uid } from '../lib/format';
import { platform } from '../platform';
import { emptySlots, getApp, notify, patchViewer, rememberRecent, saveSlots, setApp, WALL_FPS, type ViewerState, type WallSlot } from '../store/app';
import { LOST } from './comeback';
import type { controller } from './controller';
import type { BlockedAnswer, UsageAnswer, ViewerSession } from './viewer';

const TICK_MS = 1000;
const RETRY_MS = 20_000;
/** Entre duas tentativas automáticas, de qualquer quadro: o servidor aceita 10 pedidos por minuto. */
const GAP_MS = 10_000;
/** Tempo para o Windows de lá realmente cair, e para o aplicativo abrir depois do login. */
const COMEBACK_MS = { restart: 25_000, login: 5_000 };
/** O pedido não chegou a uma resposta do dono: vale tentar de novo. */
const TRY_AGAIN = ['TARGET_OFFLINE', 'BUSY', 'RATE_LIMITED', 'busy', 'timeout'];

/** A ligação caiu, sem ninguém ter encerrado: só então o quadro volta sozinho com a senha. */
const DROPPED = ['peer_lost', 'connection_failed'];
/** Com a janela fechada (na bandeja) ninguém assiste: depois disso, os outros computadores são liberados. */
const UNWATCHED_MS = 60_000;

interface Link {
  session: ViewerSession | null;
  /** Senha que funcionou nesta execução. */
  password: string | null;
  /** Bilhete para voltar depois de reiniciar ou de alguém entrar no Windows. */
  ticket: string | null;
  after: 'restart' | 'login';
  retryAt: number;
  /** Estava ampliado quando caiu: volta ampliado. */
  reopen: boolean;
}

const emptyLink = (): Link => ({ session: null, password: null, ticket: null, after: 'login', retryAt: 0, reopen: false });

export class Wall {
  private links = emptySlots().map(emptyLink);
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastAuto = 0;
  private hiddenSince = 0;

  constructor(private app: Pick<typeof controller, 'send' | 'deviceName' | 'admit' | 'open'> & { viewer: ViewerSession | null }) {}

  // ---- quadros ---------------------------------------------------------------

  add(index: number, targetRaw: string, password?: string): void {
    const deviceId = digitsOnly(targetRaw);
    const known = getApp().recents.find((r) => r.deviceId === deviceId);
    this.links[index] = { ...emptyLink(), password: password || null };
    this.put(index, { deviceId, name: known?.alias || known?.name || '', os: known?.os, status: 'idle', reqId: null, sessionId: null, error: null, view: null });
    this.connect(index);
  }

  remove(index: number): void {
    this.disconnect(index);
    this.links[index] = emptyLink();
    this.put(index, null);
  }

  connect(index: number): void {
    const slot = getApp().wall[index];
    if (!slot || slot.sessionId || slot.status === 'sending') return;
    const reqId = uid();
    this.patch(index, { status: 'sending', reqId, error: null });
    this.timer ??= setInterval(() => this.tick(), TICK_MS);
    if (!this.app.send({ type: 'connect', reqId, targetId: slot.deviceId, viewerName: this.app.deviceName })) {
      this.failed(index, 'offline', t.errors.notConnected);
    }
  }

  connectAll(): void {
    getApp().wall.forEach((s, i) => s && (s.status === 'idle' || s.status === 'waiting') && this.connect(i));
  }

  /** Encerra por escolha do usuário: não volta sozinho. */
  disconnect(index: number, reason = 'user'): void {
    const slot = getApp().wall[index];
    if (!slot) return;
    const link = this.links[index]!;
    link.ticket = null;
    if (slot.sessionId) {
      link.session?.reportMetrics();
      this.app.send(slot.status === 'pending' ? { type: 'cancel', sessionId: slot.sessionId } : { type: 'end', sessionId: slot.sessionId, reason });
    }
    this.release(index);
    this.patch(index, { status: 'idle', reqId: null, sessionId: null, error: null });
  }

  authenticate(index: number, password: string): void {
    this.links[index]!.session?.authenticate(password);
  }

  setViewport(index: number, w: number, h: number): void {
    this.links[index]!.session?.setViewport(w, h);
  }

  usage(index: number, until?: string, track?: Track): Promise<UsageAnswer> {
    return this.links[index]!.session?.usage(until, track) ?? Promise.resolve('offline');
  }

  blockedSites(index: number, change?: BlockChange): Promise<BlockedAnswer> {
    return this.links[index]!.session?.blockedSites(change) ?? Promise.resolve('offline');
  }

  // ---- ampliar ---------------------------------------------------------------

  expand(index: number): void {
    const s = getApp();
    const slot = s.wall[index];
    const session = this.links[index]?.session;
    if (!slot?.view || !session || s.viewer) return;
    this.app.viewer = session;
    setApp({ view: 'monitor', viewer: slot.view, enlarged: index });
    this.patch(index, { view: null });
    session.setQuality(s.settings.quality, s.settings.fps);
  }

  collapse(): void {
    const { enlarged, viewer } = getApp();
    if (enlarged == null || !viewer) return;
    const session = this.links[enlarged]!.session;
    // Ninguém fica com o mouse travado por uma tela que só está sendo assistida.
    if (viewer.controls?.inputBlocked) session?.blockInput(false);
    this.shrink(viewer);
    session?.setQuality('auto', WALL_FPS);
  }

  private shrink(view: ViewerState | null) {
    const index = getApp().enlarged;
    if (index == null) return;
    this.app.viewer = null;
    this.patch(index, { view: view && { ...view, zoom: 'fit' } });
    setApp({ viewer: null, enlarged: null });
    void platform.setFullscreen(false).catch(() => {});
  }

  /** O computador já está no monitoramento: amplia em vez de pedir outra conexão. */
  focus(deviceId: string): boolean {
    const i = getApp().wall.findIndex((s) => s?.deviceId === deviceId && s.view);
    if (i < 0) return false;
    this.expand(i);
    return true;
  }

  // ---- mensagens do servidor -------------------------------------------------

  private bySession(sessionId: string | null | undefined): number {
    return sessionId ? getApp().wall.findIndex((s) => s?.sessionId === sessionId) : -1;
  }

  /** Trata o que é de um quadro. Devolve false se a mensagem não é do monitoramento. */
  onMessage(m: ServerMessage): boolean {
    if (m.type === 'connect_pending' || m.type === 'error') {
      let i = m.reqId ? getApp().wall.findIndex((s) => s?.reqId === m.reqId) : -1;
      if (i < 0 && m.type === 'error') i = this.bySession(m.sessionId);
      if (i < 0) return false;
      if (m.type === 'error') {
        // Um erro no meio da sessão não a encerra; se ela acabou, o servidor avisa.
        if (!this.links[i]!.session) this.failed(i, m.code, (t.errors as Record<string, string>)[m.code] ?? m.message ?? t.errors.generic);
        return true;
      }
      this.patch(i, { status: 'pending', sessionId: m.sessionId, name: getApp().wall[i]!.name || m.target.name, os: m.target.os });
      rememberRecent({ deviceId: m.target.deviceId, name: m.target.name, os: m.target.os });
      return true;
    }
    if (!('sessionId' in m)) return false;
    const i = this.bySession(m.sessionId);
    if (i < 0) return false;
    const session = this.links[i]!.session;
    if (m.type === 'session_started') {
      if (session) session.resume();
      else this.start(i, m);
    } else if (m.type === 'signal') {
      session?.handleSignal(m.data).catch((e) => console.error('[wall] signal', e));
    } else if (m.type === 'peer_status') this.patchView(m.sessionId, { peerOffline: !m.online });
    else if (m.type === 'session_ended') this.ended(i, m.reason);
    return true;
  }

  /** Sessão que o servidor diz continuar ativa. O aplicativo pode ter sido reaberto no meio dela. */
  resume(p: SessionStartedPayload): boolean {
    let i = this.bySession(p.sessionId);
    if (i >= 0) {
      this.links[i]!.session?.resume();
      return true;
    }
    i = getApp().wall.findIndex((s) => s?.deviceId === p.peer.deviceId && !s.sessionId);
    if (i < 0) return false;
    this.start(i, p);
    return true;
  }

  private start(index: number, p: SessionStartedPayload) {
    const link = this.links[index]!;
    const state = this.app.admit(p);
    if (!state) {
      this.patch(index, { status: 'error', reqId: null, sessionId: null, error: t.endReasons.key_mismatch! });
      return;
    }
    this.patch(index, { status: 'live', reqId: null, sessionId: p.sessionId, error: null, view: { ...state, quality: 'auto', fps: WALL_FPS } });
    link.session = this.app.open(p, {
      view: { get: () => this.view(p.sessionId), patch: (patch) => this.patchView(p.sessionId, patch) },
      password: () => link.ticket ?? link.password,
      onAuth: (password, ok) => {
        if (password === link.ticket) link.ticket = null;
        else link.password = ok ? password : null;
      },
      onComeback: (ticket, after) => {
        link.ticket = ticket;
        link.after = after;
        if (after !== 'restart') return;
        this.app.send({ type: 'end', sessionId: p.sessionId, reason: 'restarting' });
        this.ended(index, 'restarting');
      },
      onFatal: (reason, message) => {
        if (this.links[index] !== link || link.session?.sessionId !== p.sessionId) return;
        this.app.send({ type: 'end', sessionId: p.sessionId, reason });
        this.ended(index, reason, message);
      },
    });
    if (link.reopen && getApp().view === 'monitor') this.expand(index);
    link.reopen = false;
  }

  // ---- queda e volta ---------------------------------------------------------

  private ended(index: number, reason: string, message?: string) {
    const link = this.links[index]!;
    const slot = getApp().wall[index]!;
    const wasLive = !!link.session;
    const wasEnlarged = getApp().enlarged === index;
    this.release(index);
    link.reopen = wasEnlarged && !!link.ticket;
    const label = message ?? t.endReasons[reason] ?? reason;
    if (wasEnlarged && !link.ticket) notify('info', t.notif.disconnected, `${slot.name || slot.deviceId} · ${label}`);
    if (!wasLive) return this.failed(index, reason, reason === 'rejected' || reason === 'user' ? t.outgoing.rejected : label);
    if (link.ticket && LOST.includes(reason)) this.wait(index, t.monitor.restarting, COMEBACK_MS[link.after]);
    else if (link.password && DROPPED.includes(reason)) this.wait(index, label, RETRY_MS);
    else this.patch(index, { status: reason === 'user' ? 'idle' : 'error', reqId: null, sessionId: null, error: label });
  }

  private failed(index: number, code: string, label: string) {
    const link = this.links[index]!;
    if (link.ticket || (link.password && (TRY_AGAIN.includes(code) || code === 'offline'))) this.wait(index, label, RETRY_MS);
    else this.patch(index, { status: 'error', reqId: null, sessionId: null, error: label });
  }

  private wait(index: number, label: string, ms: number) {
    this.links[index]!.retryAt = Date.now() + ms;
    this.patch(index, { status: 'waiting', reqId: null, sessionId: null, error: label });
  }

  private tick() {
    const { wall, conn, viewer, outgoing } = getApp();
    if (!wall.some((s) => s && s.status !== 'idle' && s.status !== 'error')) {
      clearInterval(this.timer!);
      this.timer = null;
      return;
    }
    const now = Date.now();
    void platform.isHidden?.().then((hidden) => (this.hiddenSince = hidden ? this.hiddenSince || now : 0));
    if (this.hiddenSince) {
      if (now - this.hiddenSince > UNWATCHED_MS && !viewer) this.pause();
      return;
    }
    const waiting = wall.flatMap((s, i) => (s?.status === 'waiting' ? [i] : []));
    if (conn !== 'online' || now - this.lastAuto < GAP_MS) return;
    const due = waiting.find((i) => {
      const id = wall[i]!.deviceId;
      return now >= this.links[i]!.retryAt && viewer?.peer.deviceId !== id && outgoing?.targetId !== id;
    });
    if (due == null) return;
    this.lastAuto = now;
    this.connect(due);
  }

  /** Ninguém está vendo: encerra, e volta quando a janela abrir. Assim os computadores podem se atualizar. */
  private pause() {
    getApp().wall.forEach((slot, i) => {
      if (slot?.status !== 'live') return;
      this.disconnect(i);
      if (this.links[i]!.password) this.wait(i, t.monitor.paused, 0);
    });
  }

  /** Fecha a conexão do quadro e, se ele estava ampliado, volta à grade. */
  private release(index: number) {
    const link = this.links[index]!;
    link.session?.close();
    link.session = null;
    if (getApp().enlarged === index) this.shrink(null);
    else this.patch(index, { view: null });
  }

  // ---- estado ----------------------------------------------------------------

  private view(sessionId: string): ViewerState | null {
    const s = getApp();
    if (s.viewer?.sessionId === sessionId) return s.viewer;
    return s.wall.find((w) => w?.view?.sessionId === sessionId)?.view ?? null;
  }

  private patchView(sessionId: string, patch: Partial<ViewerState> | ((v: ViewerState) => Partial<ViewerState>)) {
    if (getApp().viewer?.sessionId === sessionId) return patchViewer(patch);
    const i = getApp().wall.findIndex((w) => w?.view?.sessionId === sessionId);
    if (i < 0) return;
    const view = getApp().wall[i]!.view!;
    this.patch(i, { view: { ...view, ...(typeof patch === 'function' ? patch(view) : patch) } });
  }

  private patch(index: number, patch: Partial<WallSlot>) {
    setApp((s) => ({ wall: s.wall.map((w, i) => (i === index && w ? { ...w, ...patch } : w)) }));
  }

  private put(index: number, slot: WallSlot | null) {
    setApp((s) => ({ wall: s.wall.map((w, i) => (i === index ? slot : w)) }));
    saveSlots(getApp().wall);
  }
}
