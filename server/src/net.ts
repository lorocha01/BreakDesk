import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';
import type { Config } from './config.js';

const plain = (ip: string | undefined): string => (ip ?? '').replace(/^::ffff:/, '');

function contains(list: BlockList, ip: string): boolean {
  const v = isIP(ip);
  return v !== 0 && list.check(ip, v === 6 ? 'ipv6' : 'ipv4');
}

/** Lista de proxies confiáveis (`TRUST_PROXY`): endereços ou faixas CIDR separados por vírgula. */
function proxies(spec: string): BlockList {
  const list = new BlockList();
  for (const item of spec.split(',').map((s) => s.trim())) {
    const [ip = '', bits] = item.split('/');
    const v = isIP(ip);
    if (!v) continue;
    const family = v === 6 ? 'ipv6' : 'ipv4';
    if (bits) list.addSubnet(ip, Number(bits), family);
    else list.addAddress(ip, family);
  }
  return list;
}

/**
 * IP de quem fez a requisição. O X-Forwarded-For só vale quando quem conectou é um proxy
 * confiável: sem isso, qualquer um escolheria o IP que aparece na auditoria e nos limites.
 */
export function clientIp(cfg: Pick<Config, 'trustProxy'>, req: IncomingMessage): string {
  const peer = plain(req.socket.remoteAddress);
  if (!cfg.trustProxy) return peer;
  const xf = req.headers['x-forwarded-for'];
  const hops = (Array.isArray(xf) ? xf.join(',') : (xf ?? '')).split(',').map((s) => plain(s.trim())).filter(isIP);
  if (cfg.trustProxy === true) return hops[0] ?? peer;
  const trusted = proxies(cfg.trustProxy);
  // Da ponta mais próxima para a mais distante: o primeiro endereço que não é um proxy nosso.
  let ip = peer;
  while (contains(trusted, ip) && hops.length) ip = hops.pop()!;
  return ip;
}

/** A requisição saiu deste mesmo computador, sem passar por proxy? */
export function isSameMachine(req: IncomingMessage): boolean {
  if (req.headers['x-forwarded-for'] || req.headers['forwarded']) return false;
  const from = plain(req.socket.remoteAddress);
  return from === '::1' || from.startsWith('127.') || (from !== '' && from === plain(req.socket.localAddress));
}
