import { loadRules, type Rules } from '../lib/productivity';
import { create } from 'zustand';
import type { SignalingState } from '../net/signaling';
import {
  defaultSettings,
  type Mode,
  type Monitor,
  type PeerInfo,
  type Permissions,
  type QualityPreset,
  type RemoteControls,
  type Settings,
} from '../net/protocol';
import { uid } from '../lib/format';

export type View = 'home' | 'monitor' | 'history' | 'settings';
export type NoticeKind = 'info' | 'success' | 'warning' | 'error';

export interface Notice {
  id: string;
  kind: NoticeKind;
  title: string;
  body?: string;
  ts: number;
  read: boolean;
}

export interface Toast {
  id: string;
  kind: NoticeKind;
  title: string;
  body?: string;
}

export interface RecentDevice {
  deviceId: string;
  name: string;
  os?: string;
  alias?: string;
  favorite?: boolean;
  lastAt: number;
}

export interface Transfer {
  id: string;
  direction: 'upload' | 'download';
  name: string;
  bytes: number;
  total: number;
  state: 'pending' | 'active' | 'done' | 'cancelled' | 'error';
  message?: string;
  startedAt: number;
  speed: number;
  path?: string;
  files?: number;
}

export interface ChatMsg {
  id: string;
  from: 'me' | 'peer';
  text: string;
  ts: number;
}

export interface Stats {
  rttMs: number | null;
  pingMs: number | null;
  fps: number | null;
  bitrateKbps: number | null;
  width: number | null;
  height: number | null;
  route: 'p2p' | 'relay' | null;
  /** Transporte até o servidor TURN quando ESTE lado usa relay (udp, tcp ou tls na 443). */
  relayProtocol: 'udp' | 'tcp' | 'tls' | null;
  packetLoss: number | null;
  jitterMs: number | null;
  bytesReceived: number | null;
  level: 0 | 1 | 2 | 3 | 4;
  hostFps: number | null;
  encodeMs: number | null;
  hostCapture: string | null;
  hostEncoder: string | null;
}

export const emptyStats: Stats = {
  rttMs: null,
  pingMs: null,
  fps: null,
  bitrateKbps: null,
  width: null,
  height: null,
  route: null,
  relayProtocol: null,
  packetLoss: null,
  jitterMs: null,
  bytesReceived: null,
  level: 0,
  hostFps: null,
  encodeMs: null,
  hostCapture: null,
  hostEncoder: null,
};

export type ViewerStatus = 'connecting' | 'auth' | 'streaming' | 'reconnecting' | 'ended';

export interface ViewerState {
  sessionId: string;
  peer: PeerInfo;
  mode: Mode;
  status: ViewerStatus;
  monitors: Monitor[];
  currentMonitor: number;
  permissions: Permissions;
  stats: Stats;
  chat: ChatMsg[];
  unread: number;
  transfers: Transfer[];
  startedAt: number;
  authError: string | null;
  authBusy: boolean;
  /** Como o computador remoto aceita a conexão: 'password' e/ou 'click' (o dono aprova na tela). */
  authMethods: Array<'password' | 'click'>;
  peerOffline: boolean;
  endReason: string | null;
  quality: QualityPreset;
  fps: number;
  stream: MediaStream | null;
  hostName: string | null;
  /** null: o host não informou (versão antiga) ou a sessão ainda não começou. */
  controls: RemoteControls | null;
  /** fit: monitor inteiro na janela. actual: tamanho real, a imagem acompanha o mouse. */
  zoom: 'fit' | 'actual';
  /** O computador remoto está na tela de login do Windows. */
  loginScreen: boolean;
  /** Os atalhos do Windows (Win+R, Alt+Tab...) vão para o computador remoto. */
  remoteKeys: boolean;
}

/** Um quadro do monitoramento. */
export interface WallSlot {
  deviceId: string;
  name: string;
  os?: string;
  /** waiting: a ligação caiu e o quadro volta sozinho. */
  status: 'idle' | 'sending' | 'pending' | 'live' | 'waiting' | 'error';
  reqId: string | null;
  sessionId: string | null;
  error: string | null;
  /** null: desconectado, ou ampliado (o estado está em AppState.viewer). */
  view: ViewerState | null;
}

/** Reconexão combinada: o computador remoto reiniciou, ou alguém entrou no Windows. */
export interface ComebackState {
  targetId: string;
  name: string;
  after: 'restart' | 'login';
  startedAt: number;
  failed: boolean;
}

export interface OutgoingState {
  reqId: string;
  targetId: string;
  sessionId: string | null;
  targetName: string | null;
  status: 'sending' | 'pending' | 'rejected' | 'timeout' | 'error';
  error: string | null;
}

export type HostRunState = 'connecting' | 'awaiting_auth' | 'streaming' | 'reconnecting' | 'closed';

export interface HostState {
  sessionId: string;
  peer: PeerInfo;
  mode: Mode;
  permissions: Permissions;
  state: HostRunState;
  /** O acesso já foi liberado (senha ou aceite). Antes disso, ninguém vê a tela. */
  authorized: boolean;
  startedAt: number;
  chat: ChatMsg[];
  unread: number;
  transfers: Transfer[];
  /** Atalho que destrava, quando quem acessa bloqueou o mouse e o teclado deste computador. */
  blockedHotkey?: string | null;
}

export interface UpdateState {
  version: string;
  notes?: string;
  phase: 'downloading' | 'ready' | 'installing';
  progress: number;
}

export interface IncomingRequest {
  sessionId: string;
  /** attended: pedido antes da conexão (aceitar inicia a sessão).
   *  password: a sessão já está conectada aguardando senha; aceitar aprova na tela. */
  mode: Mode;
  viewer: PeerInfo;
  receivedAt: number;
  known: boolean;
}

export interface SecurityAlert {
  deviceId: string;
  expected: string;
  got: string;
}

export interface AppState {
  booted: boolean;
  view: View;
  identity: { publicKey: string; fingerprint: string } | null;
  deviceId: string | null;
  settings: Settings;
  conn: SignalingState;
  latency: number | null;
  serverError: string | null;
  notifications: Notice[];
  toasts: Toast[];
  recents: RecentDevice[];
  outgoing: OutgoingState | null;
  comeback: ComebackState | null;
  viewer: ViewerState | null;
  wall: (WallSlot | null)[];
  /** Quadro do monitoramento aberto na tela de sessão. */
  enlarged: number | null;
  monitorTab: 'screens' | 'usage' | 'report';
  /** Classificação dos programas e valor da hora, para a produtividade. */
  rules: Rules;
  /** O tempo de uso deste computador está sendo registrado; null: não se sabe. */
  tracking: boolean | null;
  /** E os sites também. */
  trackingSites: boolean;
  host: HostState | null;
  incoming: IncomingRequest[];
  /** A janela própria do pedido não abriu: mostra dentro do aplicativo. */
  incomingInApp: boolean;
  securityAlert: SecurityAlert | null;
  update: UpdateState | null;
  pendingPassword: string | null;
  /** Senha temporária exibida na tela inicial (só existe na memória do app). */
  tempPassword: string | null;
}

const RECENTS_KEY = 'breakdesk.recents.v1';

function loadRecents(): RecentDevice[] {
  try {
    const raw = localStorage.getItem(RECENTS_KEY);
    return raw ? (JSON.parse(raw) as RecentDevice[]) : [];
  } catch {
    return [];
  }
}

const WALL_KEY = 'breakdesk.wall.v1';
export const WALL_SIZE = 4;
/** Imagem pequena, só para acompanhar: poucos quadros por segundo poupam internet e processador. */
export const WALL_FPS = 10;

export const emptySlots = (): null[] => Array<null>(WALL_SIZE).fill(null);

function loadSlots(): (WallSlot | null)[] {
  try {
    const saved = JSON.parse(localStorage.getItem(WALL_KEY) ?? '[]') as (Pick<WallSlot, 'deviceId' | 'name' | 'os'> | null)[];
    return emptySlots().map((_, i) => {
      const s = saved[i];
      return s?.deviceId ? { deviceId: s.deviceId, name: s.name, os: s.os, status: 'idle', reqId: null, sessionId: null, error: null, view: null } : null;
    });
  } catch {
    return emptySlots();
  }
}

/** Guarda quais computadores estão no monitoramento; as senhas, nunca. */
export function saveSlots(wall: (WallSlot | null)[]): void {
  try {
    localStorage.setItem(WALL_KEY, JSON.stringify(wall.map((s) => s && { deviceId: s.deviceId, name: s.name, os: s.os })));
  } catch {
    /* ignore */
  }
}

export const useApp = create<AppState>(() => ({
  booted: false,
  view: 'home',
  identity: null,
  deviceId: null,
  settings: defaultSettings(),
  conn: 'offline',
  latency: null,
  serverError: null,
  notifications: [],
  toasts: [],
  recents: loadRecents(),
  outgoing: null,
  comeback: null,
  viewer: null,
  wall: loadSlots(),
  enlarged: null,
  monitorTab: 'screens',
  rules: loadRules(),
  tracking: null,
  trackingSites: false,
  host: null,
  incoming: [],
  incomingInApp: false,
  securityAlert: null,
  update: null,
  pendingPassword: null,
  tempPassword: null,
}));

export const setApp = useApp.setState;
export const getApp = useApp.getState;

export function patchViewer(patch: Partial<ViewerState> | ((v: ViewerState) => Partial<ViewerState>)): void {
  setApp((s) => {
    if (!s.viewer) return {};
    const p = typeof patch === 'function' ? patch(s.viewer) : patch;
    return { viewer: { ...s.viewer, ...p } };
  });
}

export function patchHost(patch: Partial<HostState> | ((h: HostState) => Partial<HostState>)): void {
  setApp((s) => {
    if (!s.host) return {};
    const p = typeof patch === 'function' ? patch(s.host) : patch;
    return { host: { ...s.host, ...p } };
  });
}

export function upsertTransfer(list: Transfer[], tr: Partial<Transfer> & { id: string }): Transfer[] {
  const idx = list.findIndex((x) => x.id === tr.id);
  if (idx === -1) {
    const fresh: Transfer = {
      direction: 'upload',
      name: '',
      bytes: 0,
      total: 0,
      state: 'active',
      startedAt: Date.now(),
      speed: 0,
      ...tr,
    };
    return [fresh, ...list];
  }
  const next = list.slice();
  next[idx] = { ...next[idx], ...tr };
  return next;
}

export function notify(kind: NoticeKind, title: string, body?: string, opts: { toast?: boolean } = {}): void {
  const id = uid();
  setApp((s) => ({
    notifications: [{ id, kind, title, body, ts: Date.now(), read: false }, ...s.notifications].slice(0, 100),
    toasts: opts.toast === false ? s.toasts : [...s.toasts, { id, kind, title, body }].slice(-4),
  }));
  if (opts.toast !== false) setTimeout(() => dismissToast(id), kind === 'error' ? 7000 : 4500);
}

export function toast(kind: NoticeKind, title: string, body?: string): void {
  const id = uid();
  setApp((s) => ({ toasts: [...s.toasts, { id, kind, title, body }].slice(-4) }));
  setTimeout(() => dismissToast(id), 3500);
}

export function dismissToast(id: string): void {
  setApp((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) }));
}

export function rememberRecent(dev: { deviceId: string; name?: string | null; os?: string | null }): void {
  setApp((s) => {
    const existing = s.recents.find((r) => r.deviceId === dev.deviceId);
    const updated: RecentDevice = {
      ...(existing ?? { deviceId: dev.deviceId, name: '' }),
      name: dev.name || existing?.name || '',
      os: dev.os || existing?.os,
      lastAt: Date.now(),
    };
    const recents = [updated, ...s.recents.filter((r) => r.deviceId !== dev.deviceId)].slice(0, 30);
    saveRecents(recents);
    return { recents };
  });
}

export function updateRecent(deviceId: string, patch: Partial<RecentDevice>): void {
  setApp((s) => {
    const recents = s.recents.map((r) => (r.deviceId === deviceId ? { ...r, ...patch } : r));
    saveRecents(recents);
    return { recents };
  });
}

export function removeRecent(deviceId: string): void {
  setApp((s) => {
    const recents = s.recents.filter((r) => r.deviceId !== deviceId);
    saveRecents(recents);
    return { recents };
  });
}

function saveRecents(r: RecentDevice[]) {
  try {
    localStorage.setItem(RECENTS_KEY, JSON.stringify(r));
  } catch {
    /* ignore */
  }
}
