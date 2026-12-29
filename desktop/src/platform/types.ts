import type { LocalAuditRow, Monitor, Permissions, Settings, Track, UsageReport } from '../net/protocol';

export interface Identity {
  publicKey: string;
  fingerprint: string;
}

/** Servidor encontrado na rede local (ordem canônica: todos os apps escolhem o primeiro). */
export interface DiscoveredServer {
  url: string;
  id: string;
  /** Endereço do mesmo servidor pela internet, se o PC servidor tiver acesso externo. */
  publicUrl?: string;
}

export interface DeviceInfo {
  hostname: string;
  os: string;
  /** Usuário logado no sistema (vazio quando indisponível, ex.: navegador). */
  osUser?: string;
  appVersion: string;
}

/** Destination for a single downloaded file (viewer side). */
export interface DownloadSink {
  /** Final path / name shown to the user. */
  readonly displayPath: string;
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

export interface UpdateInfo {
  available: boolean;
  version?: string;
  notes?: string;
  /** Baixa e confere a assinatura; `onProgress` de 0 a 1. */
  download?: (onProgress: (p: number) => void) => Promise<void>;
  /**
   * Começa a instalar; o instalador fecha e reabre o app. Falha se o usuário recusar a permissão.
   * `auto`: ninguém pediu. Devolve false se há gente usando o servidor deste PC, e nunca pede permissão.
   */
  install?: (auto: boolean) => Promise<boolean>;
}

export interface HostStartArgs {
  sessionId: string;
  mode: 'attended' | 'password';
  iceServers: unknown[];
  permissions: Permissions;
  viewer: { deviceId: string; name: string };
}

export type HostEventName =
  | 'host://offer'
  | 'host://ice'
  | 'host://state'
  | 'host://chat'
  | 'host://transfer'
  | 'host://auth'
  | 'host://input_blocked'
  | 'host://ended';

export interface HostApi {
  start(args: HostStartArgs): Promise<void>;
  signal(sessionId: string, data: unknown): Promise<void>;
  sendChat(sessionId: string, text: string): Promise<void>;
  setPermissions(sessionId: string, permissions: Permissions): Promise<void>;
  /** O dono aprovou a conexão na tela (modo de aprovação "senha ou clique"). */
  /** Quem pediu o reinício e pode voltar sem novo aceite; `restarting`: o Windows vai cair já. */
  comebackStatus(): Promise<{ viewer: string | null; restarting: boolean }>;
  approve(sessionId: string, permissions: Permissions): Promise<void>;
  stop(sessionId: string, reason: string): Promise<void>;
  listen(event: HostEventName, cb: (payload: any) => void): Promise<() => void>;
}

export interface Platform {
  kind: 'tauri' | 'web';
  canHost: boolean;
  identity(): Promise<Identity>;
  sign(message: string): Promise<string>;
  verify(publicKey: string, message: string, signature: string): Promise<boolean>;
  deviceInfo(): Promise<DeviceInfo>;
  /** Procura servidores BreakDesk na rede local (apenas desktop; web devolve []). */
  discoverServers(timeoutMs?: number): Promise<DiscoveredServer[]>;
  /** Grava no log do app (desktop: %APPDATA%\\br.com.breakdesk.app\\breakdesk.log). */
  log?(level: 'info' | 'warn' | 'error', message: string): void;
  loadSettings(): Promise<Settings>;
  saveSettings(settings: Settings): Promise<void>;
  setPermanentPassword(password: string): Promise<void>;
  clearPermanentPassword(): Promise<void>;
  /** Senha temporária atual (somente em memória no app; null = desativada ou indisponível). */
  tempPassword(): Promise<string | null>;
  renewTempPassword(): Promise<string | null>;
  /** Avisa quando a senha temporária é renovada pelo app (fim de sessão, bloqueio). */
  onTempPassword(cb: (password: string | null) => void): Promise<() => void>;
  monitors(): Promise<Monitor[]>;
  /** Ask the user where downloads go. null = cancelled. Web returns '' (browser downloads). */
  pickDownloadDir(): Promise<string | null>;
  openDownload(id: number, fileIndex: number, destRoot: string, relPath: string): Promise<DownloadSink>;
  abortDownload(id: number): Promise<void>;
  setFullscreen(on: boolean): Promise<void>;
  copyText(text: string): Promise<void>;
  readClipboardText(): Promise<string>;
  auditLocal(limit: number): Promise<LocalAuditRow[]>;
  openPath(path: string): Promise<void>;
  getAutostart(): Promise<boolean>;
  setAutostart(on: boolean): Promise<void>;
  checkUpdate(): Promise<UpdateInfo>;
  notify(title: string, body: string): void;
  /**
   * Enquanto ligado, o teclado inteiro (Win+R, Alt+Tab...) vem para cá em vez de agir neste computador.
   * Devolve a função que desliga. Só no Windows; nos outros, as teclas chegam pela página.
   */
  captureKeys?(onKey: (code: string, down: boolean) => void): () => void;
  /** A janela está fechada na bandeja. */
  isHidden?(): Promise<boolean>;
  /** Tempo de uso deste computador (precisa do serviço do Windows). */
  usage?: {
    /** null: o serviço não está instalado. */
    tracking(): Promise<{ usage: boolean; sites: boolean } | null>;
    report(until?: string): Promise<UsageReport>;
    track(track: Track): Promise<void>;
    /** Só para ver: quem usa o computador não libera os próprios sites. */
    blocked(): Promise<string[]>;
  };
  host: HostApi | null;
}
