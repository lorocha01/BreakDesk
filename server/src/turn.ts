import type { IncomingMessage } from 'node:http';
import type { Config } from './config.js';
import { hmacSha1B64 } from './crypto.js';

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

/**
 * Relay local: endereço deste servidor como o cliente o enxerga, se ele conectou direto (rede
 * local). Muitos roteadores não deixam acessar o próprio IP público de dentro da rede.
 * Conexões vindas do proxy HTTPS (internet) trazem X-Forwarded-For e usam TURN_URLS.
 */
export function lanTurnUrl(cfg: Config, req: IncomingMessage): string | null {
  if (!cfg.turnLocalPort || req.headers['x-forwarded-for']) return null;
  const ip = req.socket.localAddress?.replace(/^::ffff:/, '');
  return ip && !ip.includes(':') ? `turn:${ip}:${cfg.turnLocalPort}?transport=udp` : null;
}

/** Credenciais efêmeras no esquema REST do coturn (`use-auth-secret`). */
export function iceServersFor(
  cfg: Config,
  deviceId: string,
  lanTurn: string | null = null,
  now = Date.now(),
): { iceServers: IceServer[]; ttl: number } {
  const servers: IceServer[] = [];
  if (cfg.stunUrls.length) servers.push({ urls: cfg.stunUrls });
  if (cfg.turnUrls.length && cfg.turnSecret) {
    const expiry = Math.floor(now / 1000) + cfg.turnTtlSec;
    const username = `${expiry}:${deviceId}`;
    servers.push({ urls: lanTurn ? [lanTurn] : cfg.turnUrls, username, credential: hmacSha1B64(cfg.turnSecret, username) });
  }
  return { iceServers: servers, ttl: cfg.turnTtlSec };
}
