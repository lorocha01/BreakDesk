// Types mirroring docs/PROTOCOL.md. Keep in sync with the spec.

/** attended: o dono clicou em Aceitar antes da conexão. password: aceita automaticamente;
 *  quem acessa prova a senha pelo canal cifrado (ou o dono aprova na tela, se permitido). */
export type Mode = 'attended' | 'password';
export type ApprovalMode = 'click' | 'password' | 'both';
export type PasswordUse = 'temporary' | 'permanent' | 'both';
export type Role = 'viewer' | 'host';

export interface Permissions {
  input: boolean;
  files: boolean;
  chat: boolean;
}

export interface PeerInfo {
  deviceId: string;
  name: string;
  os: string;
  fingerprint: string;
  publicKey: string;
}

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface SessionStartedPayload {
  sessionId: string;
  role: Role;
  mode: Mode;
  peer: PeerInfo;
  permissions: Permissions;
  iceServers: IceServer[];
  resumed?: boolean;
}

export interface IceCandidateJson {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}

export type SignalData =
  | { kind: 'ready' }
  | { kind: 'offer'; sdp: string; sig: string; restart?: boolean }
  | { kind: 'answer'; sdp: string; sig: string }
  | { kind: 'ice'; candidate: IceCandidateJson }
  | { kind: 'restart_request' };

export type ErrorCode =
  | 'NOT_FOUND'
  | 'TARGET_OFFLINE'
  | 'SELF'
  | 'RATE_LIMITED'
  | 'BUSY'
  | 'BAD_REQUEST'
  | 'FORBIDDEN';

export type ServerMessage =
  | { type: 'welcome'; deviceId: string; serverTime: string | number }
  | { type: 'active_sessions'; sessions: SessionStartedPayload[] }
  | { type: 'pong'; ts: number; serverTime?: string | number }
  | {
      type: 'connect_pending';
      reqId: string;
      sessionId: string;
      target: { deviceId: string; name: string; os: string; fingerprint: string };
    }
  | { type: 'error'; reqId?: string; sessionId?: string; code: ErrorCode | string; message: string }
  | { type: 'incoming'; sessionId: string; viewer: PeerInfo }
  | ({ type: 'session_started' } & SessionStartedPayload)
  | { type: 'signal'; sessionId: string; from: string; data: SignalData }
  | { type: 'peer_status'; sessionId: string; online: boolean }
  | { type: 'session_ended'; sessionId: string; reason: string };

export type ClientMessage =
  | { type: 'ping'; ts: number }
  | { type: 'connect'; reqId: string; targetId: string; viewerName: string }
  | { type: 'cancel'; sessionId: string }
  | { type: 'accept'; sessionId: string; mode: Mode; permissions: Permissions }
  | { type: 'reject'; sessionId: string; reason?: string }
  | { type: 'signal'; sessionId: string; data: SignalData }
  | { type: 'end'; sessionId: string; reason?: string }
  | { type: 'metrics'; sessionId: string; metrics: SessionMetrics }
  | { type: 'audit'; sessionId?: string; event: string; detail?: unknown };

export interface Monitor {
  index: number;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  primary: boolean;
}

export type QualityPreset = 'auto' | 'quality' | 'balanced' | 'speed';

// Control channel
/** Tempo de uso de um dia. Horas e minutos são do relógio daquele computador. */
export interface DayUsage {
  /** AAAA-MM-DD */
  day: string;
  /** Segundos em uso, e ligado sem ninguém usando. */
  active: number;
  idle: number;
  /** Segundos em uso em cada hora. */
  hours: number[];
  /** `exe` vazio: a soma dos menos usados. */
  apps: { exe: string; name: string; secs: number; /** Parte de `secs` que também está em `sites`. */ in_sites?: number }[];
  /** Só o endereço principal; `site` vazio: a soma dos menos acessados. */
  sites?: { site: string; secs: number }[];
  /** Períodos em que ficou ligado, em minutos desde a meia-noite. */
  on: [number, number][];
}

/** Sete dias, do mais antigo para o pedido. */
export interface UsageReport {
  tracking: boolean;
  /** Os sites também são registrados. Ausente: versão que ainda não sabe fazer isso. */
  sites?: boolean;
  today: string;
  days: DayUsage[];
}

/** O que ligar ou desligar no registro. */
export interface Track {
  what: 'usage' | 'sites';
  on: boolean;
}

/** Muda os sites que um computador não abre. */
export interface BlockChange {
  block?: string[];
  allow?: string[];
}

export type ViewerControlMsg =
  | ({ t: 'blocked_sites' } & BlockChange)
  | { t: 'usage'; until?: string }
  | { t: 'track_usage'; on: boolean }
  | { t: 'track_sites'; on: boolean }
  | { t: 'auth'; password: string }
  | { t: 'mm'; x: number; y: number }
  | { t: 'md'; b: number }
  | { t: 'mu'; b: number }
  | { t: 'wh'; dx: number; dy: number }
  | { t: 'kd'; code: string; key: string }
  | { t: 'ku'; code: string; key: string }
  | { t: 'combo'; codes: string[] }
  | { t: 'text'; text: string }
  | { t: 'monitor'; index: number }
  | { t: 'quality'; preset: QualityPreset; fps: number }
  | { t: 'viewport'; w: number; h: number }
  | { t: 'keyframe' }
  | { t: 'block_input'; on: boolean }
  | { t: 'volume'; level?: number; muted?: boolean }
  | { t: 'display'; size?: [number, number] }
  | { t: 'restart' }
  | { t: 'ping'; id: number; ts: number }
  | { t: 'chat'; id: string; text: string; ts: number };

/** Controles do computador remoto (hosts antigos não enviam). */
export interface RemoteControls {
  canBlockInput: boolean;
  /** Mouse e teclado físicos do computador remoto bloqueados. */
  inputBlocked: boolean;
  /** null: sem dispositivo de saída ou sem suporte. */
  volume: { level: number; muted: boolean } | null;
  /** Resoluções do monitor em exibição (hosts antigos não enviam). `own`: a do usuário, que volta ao fim da sessão. */
  display?: { current: [number, number]; own: [number, number]; modes: [number, number][] } | null;
  /** `server`: roda o servidor, que só volta depois de alguém entrar no Windows. Hosts antigos não enviam. */
  restart?: 'yes' | 'server' | 'no';
}

export type HostControlMsg =
  | { t: 'blocked_sites'; sites?: string[]; reason?: 'password' | 'unavailable' }
  | { t: 'usage'; report?: UsageReport; reason?: 'password' | 'unavailable' }
  | { t: 'auth_required'; methods?: Array<'password' | 'click'> }
  | { t: 'auth_result'; ok: boolean; reason?: string; attemptsLeft?: number; method?: 'password' | 'click' }
  | {
      t: 'hello';
      hostName: string;
      os: string;
      monitors: Monitor[];
      current: number;
      permissions: Permissions;
      /** Ninguém entrou no Windows: quem acessa está na tela de login. */
      loginScreen?: boolean;
    }
  /** A conexão vai cair de propósito: conectar de novo ao mesmo ID usando `ticket` como senha. */
  | { t: 'comeback'; ticket: string; after: 'restart' | 'login' }
  | { t: 'monitor_changed'; index: number; width: number; height: number }
  | {
      t: 'stats';
      fps: number;
      encodeMs: number;
      bitrateKbps: number;
      width: number;
      height: number;
      /** Host capture backend: DXGI, GDI, X11, xcap (absent on older hosts). */
      capture?: string;
      /** Host encoder: OpenH264 or the Media Foundation MFT name (absent on older hosts). */
      encoder?: string;
    }
  | { t: 'pong'; id: number; ts: number }
  | { t: 'chat'; id: string; text: string; ts: number }
  | ({ t: 'controls'; reason?: 'local_release' | 'failed' } & RemoteControls)
  | { t: 'perm'; permissions: Permissions }
  | { t: 'bye'; reason: string };

// Files channel
export interface RemoteEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modified: string | number | null;
}

export type FilesMsg =
  | { op: 'ls'; reqId: string; path: string }
  | { op: 'ls_result'; reqId: string; path: string; parent: string | null; entries: RemoteEntry[] }
  | { op: 'error'; reqId?: string; id?: number; message: string }
  | { op: 'put'; id: number; name: string; relPath: string; size: number; dest?: string }
  | { op: 'put_ok'; id: number }
  | { op: 'put_err'; id: number; message: string }
  | { op: 'put_end'; id: number }
  | { op: 'done'; id: number; path?: string }
  | { op: 'get'; id: number; path: string }
  | { op: 'get_meta'; id: number; files: { fileIndex: number; relPath: string; size: number }[]; totalSize: number }
  | { op: 'file_end'; id: number; fileIndex: number }
  | { op: 'cancel'; id: number };

/** Amostra de qualidade enviada pelo viewer ao servidor (PROTOCOL.md §4). */
export interface SessionMetrics {
  route: 'p2p' | 'relay';
  relayProtocol: 'udp' | 'tcp' | 'tls' | null;
  rttMs: number | null;
  lossPct: number | null;
  jitterMs: number | null;
  bytesReceived: number | null;
}

export interface Settings {
  serverUrl: string;
  deviceName: string;
  theme: 'system' | 'light' | 'dark';
  launchOnStartup: boolean;
  /** Só relay TURN (nunca P2P direto): esconde o IP dos dois lados e atravessa redes restritas. */
  forceRelay: boolean;
  quality: QualityPreset;
  fps: number;
  audioEnabled: boolean;
  defaultPermissions: Permissions;
  access: AccessSettings;
  receiveDir: string;
  autoUpdate: boolean;
  trustedKeys: Record<string, TrustedKey>;
}

export interface AccessSettings {
  approvalMode: ApprovalMode;
  passwordUse: PasswordUse;
  /** 6–12 */
  tempLength: number;
  tempRotate: boolean;
  /** Somente leitura (derivado do hash guardado no computador). */
  hasPermanentPassword: boolean;
  allowedDeviceIds: string[];
}

export interface TrustedKey {
  publicKey: string;
  fingerprint: string;
  name?: string;
  firstSeen?: string;
}

export interface SessionRow {
  id: string;
  viewerId: string;
  hostId: string;
  viewerName: string | null;
  hostName: string | null;
  mode: Mode;
  status: 'pending' | 'active' | 'rejected' | 'cancelled' | 'timeout' | 'ended';
  role: Role;
  createdAt: string;
  acceptedAt: string | null;
  endedAt: string | null;
  durationSec: number | null;
  endReason: string | null;
  /** Qualidade agregada informada pelo viewer; `null` se a sessão não chegou a conectar. */
  metrics?: {
    route: 'p2p' | 'relay' | null;
    relayProtocol: 'udp' | 'tcp' | 'tls' | null;
    rttAvgMs: number | null;
    rttMaxMs: number | null;
    lossAvgPct: number | null;
    jitterAvgMs: number | null;
    bytesReceived: number | null;
    samples: number;
  } | null;
}

export interface AuditRow {
  id: string | number;
  at: string;
  event: string;
  actorDevice: string | null;
  sessionId: string | null;
  ip: string | null;
  detail: unknown;
}

export interface LocalAuditRow {
  at: string;
  event: string;
  sessionId?: string | null;
  peerId?: string | null;
  detail?: unknown;
}

export const DEFAULT_SERVER_URL: string =
  (import.meta.env.VITE_BREAKDESK_SERVER as string | undefined) || 'http://localhost:8080';

/** Servidor público (rendezvous na internet, com TLS) — em oposição a um servidor de rede local. */
export function isPublicServer(url: string): boolean {
  return url.startsWith('https://');
}

export function defaultSettings(): Settings {
  return {
    serverUrl: DEFAULT_SERVER_URL,
    deviceName: '',
    theme: 'dark',
    launchOnStartup: false,
    forceRelay: false,
    quality: 'auto',
    fps: 30,
    audioEnabled: false,
    defaultPermissions: { input: true, files: true, chat: true },
    access: {
      approvalMode: 'both',
      passwordUse: 'both',
      tempLength: 8,
      tempRotate: true,
      hasPermanentPassword: false,
      allowedDeviceIds: [],
    },
    receiveDir: '',
    autoUpdate: true,
    trustedKeys: {},
  };
}

export function sdpSigningMessage(sessionId: string, kind: 'offer' | 'answer', sdp: string): string {
  return `breakdesk-sdp-v1:${sessionId}:${kind}:${sdp}`;
}

export function authSigningMessage(nonce: string, deviceId: string): string {
  return `breakdesk-auth-v1:${nonce}:${deviceId}`;
}
