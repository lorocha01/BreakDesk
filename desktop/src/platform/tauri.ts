import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { defaultSettings, type LocalAuditRow, type Monitor, type Settings, type Track, type UsageReport } from '../net/protocol';
import type { DeviceInfo, DownloadSink, HostApi, Identity, Platform, DiscoveredServer } from './types';

let identityCache: Identity | null = null;

let onKey: ((code: string, down: boolean) => void) | null = null;
let keysReady: Promise<unknown> | null = null;

class TauriSink implements DownloadSink {
  constructor(
    private id: number,
    private fileIndex: number,
    readonly displayPath: string,
  ) {}
  async write(chunk: Uint8Array): Promise<void> {
    await invoke('dl_write', chunk, {
      headers: { 'x-id': String(this.id), 'x-file-index': String(this.fileIndex) },
    });
  }
  async close(): Promise<void> {
    await invoke('dl_close', { id: this.id, fileIndex: this.fileIndex });
  }
}

const host: HostApi = {
  start: (args) => invoke('host_start', { ...args }),
  signal: (sessionId, data) => invoke('host_signal', { sessionId, data }),
  sendChat: (sessionId, text) => invoke('host_send_chat', { sessionId, text }),
  setPermissions: (sessionId, permissions) => invoke('host_set_permissions', { sessionId, permissions }),
  comebackStatus: () => invoke('comeback_status'),
  approve: (sessionId, permissions) => invoke('host_approve', { sessionId, permissions }),
  stop: (sessionId, reason) => invoke('host_stop', { sessionId, reason }),
  listen: (event, cb) => listen(event, (e) => cb(e.payload)),
};

export const tauriPlatform: Platform = {
  kind: 'tauri',
  canHost: true,
  async identity() {
    identityCache ??= await invoke<Identity>('identity_get');
    return identityCache;
  },
  sign: (message) => invoke<string>('identity_sign', { message }),
  verify: (publicKey, message, signature) => invoke<boolean>('identity_verify', { publicKey, message, signature }),
  deviceInfo: () => invoke<DeviceInfo>('device_info'),
  discoverServers: (timeoutMs?: number) => invoke<DiscoveredServer[]>('discover_servers', { timeoutMs }),
  log: (level: string, message: string) => void invoke('app_log', { level, message }).catch(() => {}),
  async loadSettings() {
    const s = await invoke<Partial<Settings>>('settings_get');
    const base = defaultSettings();
    return {
      ...base,
      ...s,
      defaultPermissions: { ...base.defaultPermissions, ...(s.defaultPermissions ?? {}) },
      access: { ...base.access, ...(s.access ?? {}) },
      trustedKeys: s.trustedKeys ?? {},
    };
  },
  saveSettings: (settings) => invoke('settings_set', { settings }),
  setPermanentPassword: (password) => invoke('security_set_permanent_password', { password }),
  clearPermanentPassword: () => invoke('security_clear_permanent_password'),
  tempPassword: () => invoke<string | null>('access_temp_password'),
  renewTempPassword: () => invoke<string | null>('access_renew_temp_password'),
  onTempPassword: (cb) => listen<{ password: string | null }>('access://temp-password', (e) => cb(e.payload.password)),
  monitors: () => invoke<Monitor[]>('monitors_list'),
  async pickDownloadDir() {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const res = await open({ directory: true, multiple: false, title: 'Escolha onde salvar' });
    return typeof res === 'string' ? res : null;
  },
  async openDownload(id, fileIndex, destRoot, relPath) {
    const finalPath = await invoke<string>('dl_open', { id, fileIndex, destRoot, relPath });
    return new TauriSink(id, fileIndex, finalPath);
  },
  abortDownload: (id) => invoke('dl_abort', { id }),
  usage: {
    tracking: () => invoke<{ usage: boolean; sites: boolean } | null>('usage_tracking'),
    report: (until?: string) => invoke<UsageReport>('usage_report', { until }),
    track: ({ what, on }: Track) => invoke<void>('usage_track', { sites: what === 'sites', on }),
    blocked: () => invoke<string[]>('blocked_sites'),
  },
  isHidden: async () => !(await getCurrentWindow().isVisible()),
  captureKeys(cb) {
    onKey = cb;
    let on = true;
    const set = (v: boolean) => invoke('keys_capture', { on: v }).catch((e) => this.log?.('warn', `teclado: ${String(e)}`));
    // Só captura depois de haver quem receba as teclas.
    keysReady ??= listen<{ code: string; down: boolean }>('keys://key', (e) => onKey?.(e.payload.code, e.payload.down));
    void keysReady.then(() => on && set(true));
    return () => {
      on = false;
      if (onKey === cb) onKey = null;
      void set(false);
    };
  },
  async setFullscreen(on) {
    await getCurrentWindow().setFullscreen(on);
  },
  async copyText(text) {
    await navigator.clipboard.writeText(text);
  },
  async readClipboardText() {
    return navigator.clipboard.readText();
  },
  auditLocal: (limit) => invoke<LocalAuditRow[]>('audit_local_list', { limit }),
  openPath: (path) => invoke('open_path', { path }),
  async getAutostart() {
    const { isEnabled } = await import('@tauri-apps/plugin-autostart');
    return isEnabled();
  },
  async setAutostart(on) {
    const { enable, disable } = await import('@tauri-apps/plugin-autostart');
    if (on) await enable();
    else await disable();
  },
  async checkUpdate() {
    const found = await invoke<{ version: string; notes?: string } | null>('update_check');
    if (!found) return { available: false };
    return {
      available: true,
      ...found,
      download: (onProgress) => {
        const progress = new Channel<number>();
        progress.onmessage = onProgress;
        return invoke('update_download', { progress });
      },
      install: (auto) => invoke('update_install', { auto }),
    };
  },
  notify(title, body) {
    try {
      if ('Notification' in window && Notification.permission === 'granted') new Notification(title, { body });
    } catch {
      /* ignore */
    }
  },
  host,
};

