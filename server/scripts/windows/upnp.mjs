// Abre portas no roteador por UPnP (IGD), para quem usa o PC como servidor não precisar
// configurar o encaminhamento à mão. Também lê o IP WAN do roteador: se for diferente do IP
// público, a internet usa CGNAT e nenhuma porta aberta aqui é alcançável de fora.
import dgram from 'node:dgram';
import net, { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';

const SSDP = { host: '239.255.255.250', port: 1900 };
const TARGETS = [
  'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
  'urn:schemas-upnp-org:device:InternetGatewayDevice:2',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
];
const SERVICE = /urn:schemas-upnp-org:service:WAN(?:IP|PPP)Connection:\d/;

/** 10/8, 172.16/12, 192.168/16: qualquer aparelho da rede responde SSDP; fora disso, ignora. */
export function isPrivateIp(ip) {
  if (!isIPv4(ip ?? '')) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
}
/** Faixa que os provedores usam no CGNAT. */
export function isCgnatIp(ip) {
  if (!isIPv4(ip ?? '')) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 100 && b >= 64 && b < 128;
}

const tag = (xml, name) => new RegExp(`<(?:\\w+:)?${name}>\\s*([^<]*?)\\s*</`, 'i').exec(xml)?.[1] ?? '';

/** Endereços das descrições dos roteadores que responderam (`LOCATION`). */
function search({ timeoutMs, ssdp, accept }) {
  const locals = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
  const found = new Set();
  return Promise.all(
    (locals.length ? locals : ['0.0.0.0']).map(
      (address) =>
        new Promise((resolve) => {
          const s = dgram.createSocket('udp4');
          const done = () => {
            try {
              s.close();
            } catch {
              /* já fechado */
            }
            resolve();
          };
          s.on('error', done);
          s.on('message', (m, r) => {
            const loc = /^location:\s*(\S+)/im.exec(m.toString('latin1'))?.[1];
            // Só aceita uma descrição servida pelo próprio aparelho que respondeu.
            try {
              if (loc && new URL(loc).hostname === r.address && accept(r.address)) found.add(loc);
            } catch {
              /* URL inválida */
            }
          });
          s.bind(0, address, () => {
            for (const st of TARGETS) {
              s.send(`M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP.host}:${SSDP.port}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`, ssdp.port, ssdp.host, () => {});
            }
          });
          setTimeout(done, timeoutMs);
        }),
    ),
  ).then(() => [...found]);
}

/** Serviço de conexão WAN descrito em `location`, ou null. */
async function describe(location) {
  const xml = await (await fetch(location, { signal: AbortSignal.timeout(4000) })).text();
  for (const m of xml.matchAll(/<service>([\s\S]*?)<\/service>/gi)) {
    const type = tag(m[1], 'serviceType');
    const control = tag(m[1], 'controlURL');
    if (!SERVICE.test(type) || !control) continue;
    const url = new URL(control, tag(xml, 'URLBase') || location);
    if (url.hostname === new URL(location).hostname) return { type, url: url.href };
  }
  return null;
}

async function soap(svc, action, args = {}) {
  const body =
    '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
    `<u:${action} xmlns:u="${svc.type}">${Object.entries(args).map(([k, v]) => `<${k}>${v}</${k}>`).join('')}</u:${action}></s:Body></s:Envelope>`;
  const r = await fetch(svc.url, {
    method: 'POST',
    headers: { 'content-type': 'text/xml; charset="utf-8"', soapaction: `"${svc.type}#${action}"` },
    body,
    signal: AbortSignal.timeout(5000),
  });
  const xml = await r.text();
  if (!r.ok) throw Object.assign(new Error(tag(xml, 'errorDescription') || `HTTP ${r.status}`), { code: tag(xml, 'errorCode') });
  return xml;
}

/** IP deste PC visto pelo roteador (evita anunciar o de uma rede virtual do WSL/Hyper-V). */
function localIpTowards(url) {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: hostname, port: Number(port || 80), timeout: 4000 }, () => {
      const ip = s.localAddress;
      s.destroy();
      resolve(ip);
    });
    s.once('timeout', () => s.destroy(new Error('roteador não respondeu')));
    s.once('error', reject);
  });
}

/**
 * Pede ao roteador `ports: [{ port, protocol: 'TCP'|'UDP' }]` apontando para este PC.
 * Devolve `{ wanIp, lanIp, opened, failed }` ou `null` se nenhum roteador aceitou UPnP.
 */
export async function openPorts(ports, { timeoutMs = 2500, ssdp = SSDP, accept = isPrivateIp } = {}) {
  for (const location of await search({ timeoutMs, ssdp, accept })) {
    try {
      const svc = await describe(location);
      if (!svc) continue;
      const lanIp = await localIpTowards(svc.url);
      const wanIp = tag(await soap(svc, 'GetExternalIPAddress').catch(() => ''), 'NewExternalIPAddress');
      const opened = [];
      const failed = [];
      for (const p of ports) {
        const args = (lease) => ({
          NewRemoteHost: '',
          NewExternalPort: p.port,
          NewProtocol: p.protocol,
          NewInternalPort: p.port,
          NewInternalClient: lanIp,
          NewEnabled: 1,
          NewPortMappingDescription: 'BreakDesk',
          NewLeaseDuration: lease,
        });
        try {
          // Com validade, a porta fecha sozinha quando o servidor deixa de ser usado; alguns
          // roteadores (erro 725) só aceitam regra permanente.
          await soap(svc, 'AddPortMapping', args(7200)).catch((e) => {
            if (e.code !== '725') throw e;
            return soap(svc, 'AddPortMapping', args(0));
          });
          opened.push(p);
        } catch (e) {
          failed.push({ ...p, error: e.message });
        }
      }
      return { wanIp: isIPv4(wanIp) ? wanIp : '', lanIp, opened, failed };
    } catch {
      /* tenta o próximo aparelho */
    }
  }
  return null;
}

/** Explica o resultado em português: linhas para a janela do servidor e para o assistente. */
export function explain(result, publicIp, ports) {
  const name = (p) => `${p.protocol} ${p.port}`;
  const manual = `Libere no roteador, apontando para ${result?.lanIp || 'o IP deste PC'}: ${ports.map(name).join(' e ')}.`;
  if (!result) return { ok: false, lines: ['O roteador não aceita abrir portas sozinho (UPnP desligado).', manual] };
  if (result.wanIp && (isCgnatIp(result.wanIp) || (publicIp && result.wanIp !== publicIp))) {
    const why = isPrivateIp(result.wanIp)
      ? 'Há outro roteador na frente deste (o modem do provedor), ou o provedor usa CGNAT.'
      : 'O provedor usa CGNAT: um mesmo IP para vários clientes.';
    return {
      ok: false,
      blocked: true,
      lines: [
        `ATENÇÃO: o roteador tem o IP ${result.wanIp}, mas a internet vê ${publicIp || 'outro IP'}.`,
        why,
        'Assim ninguém de fora chega a este PC. Peça um IP público ao provedor ou use uma VPS.',
      ],
    };
  }
  if (result.failed.length) {
    return { ok: false, lines: [`O roteador recusou: ${result.failed.map((p) => `${name(p)} (${p.error})`).join(', ')}.`, manual] };
  }
  return { ok: true, lines: [`Roteador: portas ${ports.map(name).join(' e ')} abertas para ${result.lanIp}.`] };
}
