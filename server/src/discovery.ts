// Descoberta automática na rede local: o app envia um broadcast UDP "BREAKDESK_DISCOVER_V1"
// e o servidor responde (unicast) com a porta HTTP. Assim os computadores da mesma rede
// encontram o servidor sem digitar endereço. Desative com DISCOVERY=false.
import dgram from 'node:dgram';
import { randomUUID } from 'node:crypto';
import { BlockList } from 'node:net';
import os from 'node:os';

export const DISCOVERY_PORT = 41234;
export const DISCOVERY_PROBE = 'BREAKDESK_DISCOVER_V1';

const local = new BlockList();
for (const [net, bits] of [['10.0.0.0', 8], ['127.0.0.0', 8], ['100.64.0.0', 10], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) {
  local.addSubnet(net, bits, 'ipv4');
}
export const isLocalNetwork = (ip: string): boolean => local.check(ip, 'ipv4');

export function startDiscovery(httpPort: number, port = Number(process.env.DISCOVERY_PORT ?? DISCOVERY_PORT)): dgram.Socket | null {
  if (process.env.DISCOVERY === 'false') return null;
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  // `id` estável por servidor: todos os apps da rede escolhem o MESMO servidor (menor id),
  // mesmo que alguém abra um segundo servidor por engano.
  const id = process.env.BREAKDESK_INSTANCE_ID || randomUUID();
  // `publicUrl`: endereço do mesmo servidor pela internet (PC servidor com DuckDNS/HTTPS),
  // para os apps usarem quando estiverem fora desta rede.
  const publicUrl = process.env.BREAKDESK_PUBLIC_URL || undefined;
  const reply = Buffer.from(JSON.stringify({ breakdesk: 1, port: httpPort, name: os.hostname(), id, publicUrl }));
  sock.on('message', (msg, rinfo) => {
    // Só a rede local: pela internet, a resposta serviria para inundar terceiros.
    if (!isLocalNetwork(rinfo.address)) return;
    if (msg.length > 64 || !msg.toString('utf8').startsWith(DISCOVERY_PROBE)) return;
    sock.send(reply, rinfo.port, rinfo.address);
  });
  sock.on('error', (e) => {
    console.warn(`Descoberta na rede local indisponível (UDP ${port}): ${e.message}`);
    sock.close();
  });
  sock.bind(port, '0.0.0.0');
  sock.unref();
  return sock;
}
