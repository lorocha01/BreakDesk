// Host-side orchestration (desktop only). The media/input engine lives in Rust;
// this module relays signaling between the server and the Rust engine (PROTOCOL.md §5).
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  sdpSigningMessage,
  type ClientMessage,
  type PeerInfo,
  type Permissions,
  type SessionStartedPayload,
  type SignalData,
} from '../net/protocol';
import type { Platform } from '../platform/types';
import { t } from '../i18n';
import { chime } from '../lib/sound';
import { uid } from '../lib/format';
import {
  getApp,
  notify,
  patchHost,
  setApp,
  upsertTransfer,
  useApp,
  type HostRunState,
  type IncomingRequest,
} from '../store/app';
import { trustStatus, pinPeer } from './trust';
import type { RequestState } from '../screens/Request';

export interface IndicatorState {
  active: boolean;
  peerName: string;
  peerId: string;
  startedAt: number;
  state: HostRunState;
  unread: number;
  /** Atalho para destravar; null quando o mouse e o teclado estão livres. */
  blockedHotkey: string | null;
}

export class HostController {
  private unlisten: Array<() => void> = [];
  private stopping = new Set<string>();
  /** Serializes host_start and host_signal so Rust never sees a signal before its session exists. */
  private chain: Promise<void> = Promise.resolve();

  private serial(fn: () => Promise<void>): Promise<void> {
    const run = this.chain.then(fn);
    this.chain = run.catch((e) => console.error('[host]', e));
    return run;
  }

  constructor(
    private platform: Platform,
    private send: (msg: ClientMessage) => boolean,
  ) {}

  get supported(): boolean {
    return !!this.platform.host;
  }

  async init(): Promise<void> {
    const host = this.platform.host;
    if (!host) return;
    const on = async (ev: Parameters<typeof host.listen>[0], cb: (p: any) => void) => {
      try {
        this.unlisten.push(await host.listen(ev, cb));
      } catch (e) {
        console.warn('[host] listen failed', ev, e);
      }
    };
    await on('host://offer', (p: { sessionId: string; sdp: string; restart?: boolean }) => void this.onOffer(p));
    await on('host://ice', (p: { sessionId: string; candidate: any }) => {
      if (getApp().host?.sessionId !== p.sessionId) return;
      this.send({ type: 'signal', sessionId: p.sessionId, data: { kind: 'ice', candidate: p.candidate } });
    });
    await on('host://state', (p: { sessionId: string; state: HostRunState; detail?: string }) => {
      if (getApp().host?.sessionId !== p.sessionId) return;
      if (p.state === 'streaming') this.authorized();
      patchHost({ state: p.state });
      if (p.state === 'closed') {
        this.send({ type: 'end', sessionId: p.sessionId, reason: p.detail || 'ended' });
        this.finish(p.sessionId, p.detail || 'ended', true);
      }
      this.pushIndicator();
    });
    await on('host://chat', (p: { sessionId: string; id: string; text: string; ts: number }) => {
      const h = getApp().host;
      if (!h || h.sessionId !== p.sessionId) return;
      patchHost((x) => ({
        chat: [...x.chat, { id: p.id || uid(), from: 'peer', text: p.text, ts: p.ts || Date.now() }],
        unread: x.unread + 1,
      }));
      notify('info', t.notif.chatFrom(h.peer.name || h.peer.deviceId), p.text);
      this.platform.notify(t.notif.chatFrom(h.peer.name || h.peer.deviceId), p.text);
      this.pushIndicator();
    });
    await on(
      'host://transfer',
      (p: {
        sessionId: string;
        id: string | number;
        direction: 'upload' | 'download';
        name: string;
        bytes: number;
        total: number;
        state: 'active' | 'done' | 'cancelled' | 'error';
        message?: string;
      }) => {
        const h = getApp().host;
        if (h?.sessionId !== p.sessionId) return;
        // Cópia de arquivos daqui para fora: avisa já no começo, com ou sem a janela aberta.
        if (p.direction === 'download' && !h.transfers.some((x) => x.id === `h${p.id}`) && p.state === 'active') {
          const body = t.notif.filesCopiedBy(h.peer.name || h.peer.deviceId, p.name);
          notify('warning', t.notif.filesCopied, body);
          if (!h.transfers.some((x) => x.direction === 'download')) this.platform.notify(t.notif.filesCopied, body);
        }
        patchHost((x) => ({
          transfers: upsertTransfer(x.transfers, {
            id: `h${p.id}`,
            direction: p.direction,
            name: p.name,
            bytes: p.bytes,
            total: p.total,
            state: p.state,
            message: p.message,
          }),
        }));
        if (p.state === 'done') notify('success', t.notif.transferDone, p.name, { toast: false });
        if (p.state === 'error') notify('error', t.notif.transferFailed, p.message || p.name);
      },
    );
    await on('host://auth', (p: { sessionId: string; ok: boolean; viewerId: string; method?: string | null }) => {
      this.send({
        type: 'audit',
        sessionId: p.sessionId,
        event: p.ok ? (p.method === 'click' ? 'approved_on_screen' : 'auth_ok') : 'auth_failed',
        detail: { viewerId: p.viewerId, method: p.method ?? null },
      });
      if (p.ok) {
        // Autorizado (senha ou clique): o pedido de aprovação na tela deixa de valer.
        setApp((st) => ({ incoming: st.incoming.filter((r) => r.sessionId !== p.sessionId) }));
        if (getApp().host?.sessionId === p.sessionId) this.authorized();
        const peer = getApp().host?.peer;
        const who = peer?.name || p.viewerId;
        if (p.method === 'click') notify('info', t.notif.connected, t.hosting.beingAccessed(who));
        else notify('warning', t.notif.passwordAccess, t.hosting.beingAccessed(who));
      } else notify('warning', t.notif.authFailed, `ID ${p.viewerId}`);
    });
    await on('host://input_blocked', (p: { sessionId: string; blocked: boolean; hotkey: string }) => {
      if (getApp().host?.sessionId !== p.sessionId) return;
      patchHost({ blockedHotkey: p.blocked ? p.hotkey : null });
      this.pushIndicator();
      if (p.blocked) this.platform.notify(t.hosting.inputBlocked, t.hosting.inputBlockedHint(p.hotkey));
    });
    await on('host://ended', (p: { sessionId: string; reason: string }) => {
      if (getApp().host?.sessionId !== p.sessionId) return;
      this.send({ type: 'end', sessionId: p.sessionId, reason: p.reason });
      this.finish(p.sessionId, p.reason, true);
    });

    // Janela do pedido de acesso (ela carrega junto com o app, escondida)
    this.unlisten.push(useApp.subscribe((s, prev) => s.incoming !== prev.incoming && this.pushRequest()));
    this.unlisten.push(await listen('request://hello', () => this.pushRequest()));
    this.unlisten.push(
      await listen<{ sessionId: string; permissions: Permissions }>('request://accept', (e) => this.accept(e.payload.sessionId, e.payload.permissions)),
    );
    this.unlisten.push(await listen<{ sessionId: string }>('request://reject', (e) => this.reject(e.payload.sessionId)));

    // Indicator window → main window
    this.unlisten.push(await listen('indicator://hello', () => this.pushIndicator()));
    this.unlisten.push(await listen('indicator://end', () => void this.end('user')));
    this.unlisten.push(
      await listen('indicator://open-chat', async () => {
        await this.showMain();
        setApp({ view: 'home' });
        window.dispatchEvent(new CustomEvent('breakdesk:open-host-chat'));
      }),
    );
  }

  private async showMain() {
    try {
      const w = getCurrentWindow();
      await w.show();
      await w.unminimize();
      await w.setFocus();
    } catch {
      /* window API not permitted */
    }
  }

  // ---- signaling from server -------------------------------------------------

  /**
   * Pedido de conexão. Conforme o modo de aprovação deste computador:
   * - click: mostra o pedido; só conecta se o dono clicar em Aceitar (modo `attended`);
   * - password: aceita a sinalização (modo `password`); nada é enviado até a senha ser provada
   *   pelo canal cifrado (verificação no núcleo Rust);
   * - both: como `password`, e o dono também pode aprovar na tela enquanto a senha é pedida.
   */
  async onIncoming(sessionId: string, viewer: PeerInfo): Promise<void> {
    if (!this.supported) {
      this.send({ type: 'reject', sessionId, reason: 'not_allowed' });
      return;
    }
    const back = await this.platform.host!.comebackStatus().catch(() => null);
    const s = getApp();
    if (s.host || back?.restarting) {
      this.send({ type: 'reject', sessionId, reason: 'busy' });
      return;
    }
    const trust = trustStatus(viewer);
    if (trust === 'mismatch') {
      this.send({ type: 'reject', sessionId, reason: 'key_mismatch' });
      setApp({
        securityAlert: { deviceId: viewer.deviceId, expected: s.settings.trustedKeys[viewer.deviceId]?.fingerprint ?? '', got: viewer.fingerprint },
      });
      notify('error', t.notif.keyChanged, t.errors.keyMismatch);
      return;
    }
    const a = s.settings.access;
    const listed = a.allowedDeviceIds.length === 0 || a.allowedDeviceIds.includes(viewer.deviceId);
    const hasPassword = (a.passwordUse !== 'permanent' && !!s.tempPassword) || (a.passwordUse !== 'temporary' && a.hasPermanentPassword);
    const byPassword = a.approvalMode !== 'click' && hasPassword && listed;
    // Quem pediu o reinício volta com o bilhete, que o núcleo confere como confere a senha.
    if (byPassword || back?.viewer === viewer.deviceId) {
      // A senha é verificada ponta a ponta pelo núcleo Rust, pelo canal de dados cifrado.
      this.send({ type: 'accept', sessionId, mode: 'password', permissions: s.settings.defaultPermissions });
      return;
    }
    if (a.approvalMode === 'password') {
      this.send({ type: 'reject', sessionId, reason: 'not_allowed' });
      this.send({ type: 'audit', sessionId, event: 'password_access_refused', detail: { viewerId: viewer.deviceId, listed, hasPassword } });
      return;
    }
    this.promptApproval({ sessionId, mode: 'attended', viewer, receivedAt: Date.now(), known: trust === 'known' });
  }

  private promptApproval(req: IncomingRequest) {
    const { sessionId, viewer } = req;
    setApp((st) => ({ incoming: [...st.incoming.filter((r) => r.sessionId !== sessionId), req] }));
    chime();
    notify('info', t.notif.incoming, `${viewer.name || 'ID'} · ${viewer.deviceId}`, { toast: false });
    this.platform.notify(t.notif.incoming, `${viewer.name || ''} (${viewer.deviceId})`);
    void this.openRequest();
  }

  accept(sessionId: string, permissions: Permissions): void {
    const req = getApp().incoming.find((r) => r.sessionId === sessionId);
    setApp((st) => ({ incoming: st.incoming.filter((r) => r.sessionId !== sessionId) }));
    if (req?.mode === 'password') {
      // Sessão já conectada aguardando senha: o dono aprova na tela.
      const h = getApp().host;
      if (!h || h.sessionId !== sessionId || !this.platform.host) return;
      patchHost({ permissions });
      void this.platform.host.approve(sessionId, permissions).catch((e) => {
        console.warn('[host] approve', e);
        notify('error', t.errors.generic, String(e));
      });
      return;
    }
    if (getApp().host) {
      this.send({ type: 'reject', sessionId, reason: 'busy' });
      return;
    }
    this.send({ type: 'accept', sessionId, mode: 'attended', permissions });
  }

  reject(sessionId: string, reason = 'user'): void {
    const req = getApp().incoming.find((r) => r.sessionId === sessionId);
    setApp((st) => ({ incoming: st.incoming.filter((r) => r.sessionId !== sessionId) }));
    if (req?.mode === 'password') {
      if (getApp().host?.sessionId === sessionId) void this.end('rejected');
      return;
    }
    this.send({ type: 'reject', sessionId, reason });
  }

  onStarted(p: SessionStartedPayload): Promise<void> {
    return this.serial(() => this.doStart(p));
  }

  private async doStart(p: SessionStartedPayload): Promise<void> {
    const host = this.platform.host;
    const cur = getApp().host;
    if (cur && cur.sessionId === p.sessionId) return; // resumed, engine still running
    if (!host || cur) {
      this.send({ type: 'end', sessionId: p.sessionId, reason: 'busy' });
      return;
    }
    if (p.resumed) {
      // App restarted while a session was active: do not silently resume hosting.
      this.send({ type: 'end', sessionId: p.sessionId, reason: 'ended' });
      return;
    }
    if (trustStatus(p.peer) === 'mismatch') {
      this.send({ type: 'end', sessionId: p.sessionId, reason: 'key_mismatch' });
      return;
    }
    // Com senha, só vira conhecido depois de liberado (authorized): pedir acesso não basta.
    if (p.mode !== 'password') await pinPeer(p.peer);
    setApp({
      host: {
        sessionId: p.sessionId,
        peer: p.peer,
        mode: p.mode,
        permissions: p.permissions,
        state: 'connecting',
        authorized: p.mode !== 'password',
        startedAt: Date.now(),
        chat: [],
        unread: 0,
        transfers: [],
      },
    });
    // Com senha, o acesso só é liberado após a autenticação (aviso no handler de host://auth).
    if (p.mode !== 'password') notify('info', t.notif.connected, t.hosting.beingAccessed(p.peer.name || p.peer.deviceId));
    try {
      await host.start({
        sessionId: p.sessionId,
        mode: p.mode,
        iceServers: p.iceServers,
        permissions: p.permissions,
        viewer: { deviceId: p.peer.deviceId, name: p.peer.name },
      });
    } catch (e) {
      console.error('[host] start failed', e);
      notify('error', t.errors.generic, String(e));
      this.send({ type: 'end', sessionId: p.sessionId, reason: 'connection_failed' });
      this.finish(p.sessionId, 'connection_failed', false);
      return;
    }
    if (p.mode !== 'password') void this.openIndicator();
    if (p.mode === 'password' && getApp().settings.access.approvalMode === 'both') {
      // Enquanto quem acessa não prova a senha, o dono pode aprovar (ou recusar) na tela.
      this.promptApproval({
        sessionId: p.sessionId,
        mode: 'password',
        viewer: p.peer,
        receivedAt: Date.now(),
        known: trustStatus(p.peer) === 'known',
      });
    }
  }

  onSignal(sessionId: string, data: SignalData): Promise<void> {
    return this.serial(() => this.doSignal(sessionId, data));
  }

  private async doSignal(sessionId: string, data: SignalData): Promise<void> {
    const h = getApp().host;
    const host = this.platform.host;
    if (!h || !host || h.sessionId !== sessionId) return;
    if (data.kind === 'answer') {
      const ok = await this.platform.verify(h.peer.publicKey, sdpSigningMessage(sessionId, 'answer', data.sdp), data.sig ?? '');
      if (!ok) {
        notify('error', t.notif.keyChanged, t.errors.badSignature);
        await this.end('bad_signature');
        return;
      }
    }
    if (data.kind === 'offer') return; // host never accepts offers
    try {
      await host.signal(sessionId, data);
    } catch (e) {
      console.warn('[host] signal', e);
    }
  }

  private async onOffer(p: { sessionId: string; sdp: string; restart?: boolean }) {
    if (getApp().host?.sessionId !== p.sessionId) return;
    const sig = await this.platform.sign(sdpSigningMessage(p.sessionId, 'offer', p.sdp));
    this.send({ type: 'signal', sessionId: p.sessionId, data: { kind: 'offer', sdp: p.sdp, sig, restart: !!p.restart } });
  }

  onSessionEnded(sessionId: string, reason: string): void {
    setApp((st) => ({ incoming: st.incoming.filter((r) => r.sessionId !== sessionId) }));
    if (getApp().host?.sessionId === sessionId) this.finish(sessionId, reason, false);
  }

  onPeerStatus(sessionId: string, online: boolean): void {
    if (getApp().host?.sessionId !== sessionId) return;
    if (!online) patchHost({ state: 'reconnecting' });
    this.pushIndicator();
  }

  async end(reason = 'user'): Promise<void> {
    const h = getApp().host;
    if (!h) return;
    this.send({ type: 'end', sessionId: h.sessionId, reason });
    this.finish(h.sessionId, reason, false);
  }

  sendChat(text: string): void {
    const h = getApp().host;
    if (!h || !this.platform.host) return;
    const id = uid();
    void this.platform.host.sendChat(h.sessionId, text).catch((e) => console.warn(e));
    patchHost((x) => ({ chat: [...x.chat, { id, from: 'me', text, ts: Date.now() }] }));
  }

  async setPermissions(permissions: Permissions): Promise<void> {
    const h = getApp().host;
    if (!h || !this.platform.host) return;
    patchHost({ permissions });
    try {
      await this.platform.host.setPermissions(h.sessionId, permissions);
    } catch (e) {
      console.warn(e);
    }
  }

  private finish(sessionId: string, reason: string, engineAlreadyStopped: boolean) {
    if (this.stopping.has(sessionId)) return;
    this.stopping.add(sessionId);
    setApp((st) => ({ incoming: st.incoming.filter((r) => r.sessionId !== sessionId) }));
    const h = getApp().host;
    if (!engineAlreadyStopped && this.platform.host) {
      void this.platform.host.stop(sessionId, reason).catch(() => {});
    }
    if (h && h.sessionId === sessionId) {
      setApp({ host: null });
      notify('info', t.notif.disconnected, `${h.peer.name || h.peer.deviceId} · ${t.endReasons[reason] ?? reason}`);
    }
    void this.closeIndicator();
    setTimeout(() => this.stopping.delete(sessionId), 5000);
  }

  // ---- janela do pedido de acesso ------------------------------------------

  private pushRequest(): void {
    const { incoming, settings } = getApp();
    const state: RequestState = { req: incoming[0] ?? null, defaults: settings.defaultPermissions, waiting: Math.max(0, incoming.length - 1) };
    void emit('request://state', state).catch(() => {});
  }

  /** Acesso liberado: só agora existe uma sessão ativa, e a barra dela fica à vista até o fim. */
  private authorized(): void {
    const h = getApp().host;
    if (!h || h.authorized) return;
    void pinPeer(h.peer);
    patchHost({ authorized: true, startedAt: Date.now() });
    void this.openIndicator();
  }

  /** Mostra só o cartão do pedido, por cima das outras janelas. O aplicativo continua como estava. */
  private async openRequest(): Promise<void> {
    try {
      const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
      const w = await WebviewWindow.getByLabel('request');
      if (!w) throw new Error('janela inexistente');
      this.pushRequest();
      await w.show();
      setApp({ incomingInApp: false });
    } catch (e) {
      this.platform.log?.('warn', `janela do pedido: ${String(e)}`);
      setApp({ incomingInApp: true });
      await this.showMain();
    }
  }

  // ---- always-on-top session indicator --------------------------------------

  indicatorState(): IndicatorState {
    const h = getApp().host;
    return h
      ? { active: true, peerName: h.peer.name, peerId: h.peer.deviceId, startedAt: h.startedAt, state: h.state, unread: h.unread, blockedHotkey: h.blockedHotkey ?? null }
      : { active: false, peerName: '', peerId: '', startedAt: 0, state: 'closed', unread: 0, blockedHotkey: null };
  }

  pushIndicator(): void {
    if (!this.supported) return;
    void emit('indicator://state', this.indicatorState()).catch(() => {});
  }

  private async openIndicator() {
    try {
      const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
      const existing = await WebviewWindow.getByLabel('indicator');
      // Criada na inicialização (src-tauri/tauri.conf.json); o tamanho e a transparência estão lá.
      await existing?.show();
      this.pushIndicator();
    } catch (e) {
      console.warn('[indicator] unavailable', e);
    }
  }

  private async closeIndicator() {
    this.pushIndicator();
    try {
      const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
      const w = await WebviewWindow.getByLabel('indicator');
      await w?.close();
    } catch {
      /* ignore */
    }
  }
}
