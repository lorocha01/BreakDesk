import { z } from 'zod';

const list = (v: string | undefined, def: string[]): string[] =>
  v === undefined || v.trim() === '' ? def : v.split(',').map((s) => s.trim()).filter(Boolean);

export interface Config {
  env: 'development' | 'production' | 'test';
  port: number;
  host: string;
  databaseUrl: string;
  jwtSecret: string;
  turnSecret: string;
  turnUrls: string[];
  stunUrls: string[];
  turnTtlSec: number;
  /** Porta do relay local (PC como servidor): quem está na rede o acessa pelo endereço interno. */
  turnLocalPort: number | null;
  corsOrigins: string[];
  trustProxy: boolean | string;
  /** Tempos do hub de sinalização (configuráveis para testes). */
  pendingTimeoutMs: number;
  peerGraceMs: number;
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
  /** Limites */
  connectPerMinute: number;
  maxPendingPerHost: number;
  registerPerHour: number;
  /**
   * Cadastro aberto de contas de técnico. Desligado por padrão: a primeira conta criada vira
   * administradora e as demais são criadas por ela no painel (POST /admin/users).
   */
  allowSelfRegister: boolean;
  loginMaxFailures: number;
  /** Falhas de login somadas por endereço, qualquer que seja o e-mail. */
  loginMaxFailuresPerIp: number;
  loginWindowMs: number;
  maxMessageBytes: number;
  /** Mensagens de sinalização por segundo de um dispositivo (com folga de 10 s). */
  messagesPerSecond: number;
  /** Eventos de auditoria por minuto que um dispositivo pode gravar. */
  auditPerMinute: number;
  /** Dias em que auditoria e histórico ficam guardados (0 = para sempre). */
  retentionDays: number;
  /** Intervalo mínimo entre amostras de métricas aceitas da mesma sessão. */
  metricsMinIntervalMs: number;
  logLevel: string;
}

const DEFAULT_ORIGINS = [
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
  'http://localhost:1420',
  'http://127.0.0.1:1420',
  'http://localhost:5173',
];

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const nodeEnv = z.enum(['development', 'production', 'test']).catch('development').parse(env.NODE_ENV);
  let jwtSecret = env.JWT_SECRET ?? '';
  if (jwtSecret.length < 32) {
    if (nodeEnv === 'production') {
      throw new Error('JWT_SECRET ausente ou curto (mínimo 32 caracteres) em produção.');
    }
    jwtSecret = jwtSecret || 'dev-only-insecure-jwt-secret-change-me-0123456789';
  }
  const tp = env.TRUST_PROXY;
  const cfg: Config = {
    env: nodeEnv,
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? '0.0.0.0',
    databaseUrl: env.DATABASE_URL ?? 'postgres://breakdesk@127.0.0.1:5433/breakdesk',
    jwtSecret,
    turnSecret: env.TURN_SECRET ?? '',
    turnUrls: list(env.TURN_URLS, []),
    // "none" desliga o STUN (redes fechadas, onde só o relay TURN/TLS funciona).
    stunUrls: env.STUN_URLS?.trim() === 'none' ? [] : list(env.STUN_URLS, ['stun:stun.l.google.com:19302']),
    turnTtlSec: Number(env.TURN_TTL_SEC ?? 6 * 3600),
    turnLocalPort: env.TURN_LOCAL_PORT ? Number(env.TURN_LOCAL_PORT) : null,
    corsOrigins: list(env.CORS_ORIGINS, DEFAULT_ORIGINS),
    trustProxy: tp === undefined || tp === '' ? false : tp === 'true' ? true : tp === 'false' ? false : tp,
    pendingTimeoutMs: 60_000,
    peerGraceMs: 45_000,
    heartbeatIntervalMs: 25_000,
    heartbeatTimeoutMs: 60_000,
    connectPerMinute: 10,
    maxPendingPerHost: 3,
    registerPerHour: Number(env.REGISTER_PER_HOUR ?? 20),
    allowSelfRegister: env.ALLOW_SELF_REGISTER === 'true',
    loginMaxFailures: 5,
    loginMaxFailuresPerIp: 20,
    loginWindowMs: 15 * 60_000,
    maxMessageBytes: 64 * 1024,
    messagesPerSecond: 50,
    auditPerMinute: 60,
    retentionDays: Number(env.RETENTION_DAYS ?? 190),
    metricsMinIntervalMs: 4_000,
    logLevel: env.LOG_LEVEL ?? (nodeEnv === 'test' ? 'silent' : 'info'),
    ...overrides,
  };
  if (!Number.isInteger(cfg.retentionDays) || cfg.retentionDays < 0) throw new Error('RETENTION_DAYS deve ser um número inteiro de dias (0 = para sempre).');
  if (cfg.env === 'production' && cfg.turnUrls.length > 0 && cfg.turnSecret.length < 16) {
    throw new Error('TURN_SECRET ausente ou curto (mínimo 16 caracteres) com TURN_URLS definido.');
  }
  // TURN sem credencial quebra o RTCPeerConnection nos navegadores e no host: falha já na subida.
  const badStun = cfg.stunUrls.filter((u) => !/^stuns?:/i.test(u));
  if (badStun.length) throw new Error(`STUN_URLS aceita só URLs stun:/stuns: (TURN vai em TURN_URLS): ${badStun.join(', ')}`);
  const badTurn = cfg.turnUrls.filter((u) => !/^turns?:/i.test(u));
  if (badTurn.length) throw new Error(`TURN_URLS aceita só URLs turn:/turns:: ${badTurn.join(', ')}`);
  return cfg;
}
