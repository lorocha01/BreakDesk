import dgram from 'node:dgram';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error módulo .mjs sem tipos (roda direto no Node do Windows)
import { explain, isCgnatIp, isPrivateIp, openPorts } from '../scripts/windows/upnp.mjs';

const PORTS = [
  { port: 443, protocol: 'TCP' },
  { port: 3478, protocol: 'UDP' },
];
const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)!.address;

type Args = Record<string, string>;
const closers: Array<() => void> = [];
afterEach(() => closers.splice(0).forEach((c) => c()));

/** Roteador de mentira: responde ao SSDP e ao SOAP como um IGD. */
async function fakeRouter(wanIp: string, onMap: (a: Args) => string | null, location?: string) {
  const maps: Args[] = [];
  const web = http.createServer((q, r) => {
    let body = '';
    q.on('data', (d) => (body += d));
    q.on('end', () => {
      if (q.url === '/desc.xml')
        return r.end(
          `<root><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:Layer3Forwarding:1</serviceType><controlURL>/no</controlURL></service></serviceList><deviceList><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/ctl</controlURL></service></serviceList></device></deviceList></device></root>`,
        );
      if (String(q.headers.soapaction).includes('GetExternalIPAddress'))
        return r.end(`<s:Envelope><s:Body><u:R><NewExternalIPAddress>${wanIp}</NewExternalIPAddress></u:R></s:Body></s:Envelope>`);
      const a = Object.fromEntries([...body.matchAll(/<(New\w+)>([^<]*)</g)].map((m) => [m[1], m[2]]));
      const err = onMap(a);
      if (err) {
        r.statusCode = 500;
        return r.end(`<UPnPError><errorCode>${err}</errorCode><errorDescription>erro ${err}</errorDescription></UPnPError>`);
      }
      maps.push(a);
      r.end('<ok/>');
    });
  });
  await new Promise<void>((ok) => web.listen(0, lan, ok));
  const url = location ?? `http://${lan}:${(web.address() as AddressInfo).port}/desc.xml`;
  const ssdp = dgram.createSocket('udp4');
  ssdp.on('message', (_m, from) => ssdp.send(`HTTP/1.1 200 OK\r\nLOCATION: ${url}\r\n\r\n`, from.port, from.address));
  await new Promise<void>((ok) => ssdp.bind(0, lan, ok));
  closers.push(() => web.close(), () => ssdp.close());
  // `accept`: o endereço da máquina de teste pode não ser privado.
  return { maps, opts: { timeoutMs: 400, ssdp: { host: lan, port: ssdp.address().port }, accept: () => true } };
}

describe('upnp', () => {
  it('abre as portas para o IP deste PC, com validade', async () => {
    const r = await fakeRouter('138.0.0.9', () => null);
    const res = await openPorts(PORTS, r.opts);
    expect(res).toMatchObject({ wanIp: '138.0.0.9', lanIp: lan, opened: PORTS, failed: [] });
    expect(r.maps.map((m) => [m.NewExternalPort, m.NewProtocol, m.NewInternalClient, m.NewLeaseDuration])).toEqual([
      ['443', 'TCP', lan, '7200'],
      ['3478', 'UDP', lan, '7200'],
    ]);
    expect(explain(res, '138.0.0.9', PORTS).ok).toBe(true);
  });

  it('repete sem validade quando o roteador só aceita regra permanente', async () => {
    const r = await fakeRouter('138.0.0.9', (a) => (a.NewLeaseDuration === '0' ? null : '725'));
    expect((await openPorts(PORTS, r.opts)).opened).toHaveLength(2);
    expect(r.maps.every((m) => m.NewLeaseDuration === '0')).toBe(true);
  });

  it('relata a porta recusada e ensina o caminho manual', async () => {
    const r = await fakeRouter('138.0.0.9', (a) => (a.NewExternalPort === '443' ? '718' : null));
    const e = explain(await openPorts(PORTS, r.opts), '138.0.0.9', PORTS);
    expect(e.ok).toBe(false);
    expect(e.lines.join(' ')).toContain('TCP 443 (erro 718)');
    expect(e.lines.join(' ')).toContain(lan);
  });

  it('avisa CGNAT e roteador duplo', async () => {
    const r = await fakeRouter('100.70.1.2', () => null);
    const e = explain(await openPorts(PORTS, r.opts), '138.0.0.9', PORTS);
    expect(e).toMatchObject({ ok: false, blocked: true });
    expect(explain({ wanIp: '192.168.0.2', lanIp: lan, opened: PORTS, failed: [] }, '138.0.0.9', PORTS).lines[1]).toContain('outro roteador');
    expect(isCgnatIp('100.63.0.1') || isCgnatIp('100.128.0.1')).toBe(false);
  });

  it('ignora descrição em outro endereço e devolve null sem roteador', async () => {
    const r = await fakeRouter('138.0.0.9', () => null, 'http://203.0.113.5/desc.xml');
    expect(await openPorts(PORTS, r.opts)).toBeNull();
    expect(r.maps).toHaveLength(0);
    expect(explain(null, '', PORTS).lines[0]).toContain('UPnP');
    expect(isPrivateIp('172.32.0.1') || isPrivateIp('8.8.8.8')).toBe(false);
  });
});
