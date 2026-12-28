// Inicializador do servidor BreakDesk para Windows (pacote portátil).
// - Banco PostgreSQL embutido (PGlite) em .\dados\db — nada para instalar.
// - Gera e guarda um JWT_SECRET forte em .\dados\config.json na primeira execução.
// - Mostra os endereços que os apps devem usar em Configurações → Geral → Servidor.
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { publicUrlOf, startInternet } from './internet.mjs';
import { startRelay } from './relay.mjs';
import { explain, openPorts } from './upnp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
// Dados graváveis pelo usuário (a pasta de instalação em Arquivos de Programas é só leitura).
const dataDir =
  process.env.BREAKDESK_DATA_DIR ||
  (process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'BreakDesk', 'Servidor')
    : path.join(here, 'dados'));
mkdirSync(dataDir, { recursive: true });
const cfgFile = path.join(dataDir, 'config.json');
let cfg = {};
if (existsSync(cfgFile)) cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
if (!cfg.jwtSecret || !cfg.instanceId) {
  cfg.jwtSecret ||= randomBytes(48).toString('base64url');
  cfg.instanceId ||= randomUUID();
  writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
}
const port = Number(process.env.PORT || cfg.port || 8080);

process.env.NODE_ENV ??= 'production';
process.env.JWT_SECRET ??= cfg.jwtSecret;
process.env.PORT = String(port);
process.env.DATABASE_URL ??= 'pglite:' + path.join(dataDir, 'db');
process.env.MIGRATE_ON_START ??= 'true';
process.env.BREAKDESK_INSTANCE_ID ??= cfg.instanceId;
process.env.LOG_LEVEL ??= 'warn';
const publicUrl = publicUrlOf(cfg);
// Relay próprio (breakdesk-relay), só com acesso pela internet ligado. Quem definir `turnUrls` e
// `turnSecret` no config.json usa um TURN externo no lugar dele.
const relayBin = process.env.BREAKDESK_RELAY_BIN || path.join(here, 'breakdesk-relay.exe');
const turnPort = Number(cfg.turnPort || 3478);
const ownRelay = Boolean(publicUrl && !cfg.turnUrls && !process.env.TURN_URLS && existsSync(relayBin));
if (ownRelay) {
  if (!cfg.turnSecret) {
    cfg.turnSecret = randomBytes(32).toString('hex');
    writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  }
  process.env.TURN_URLS = `turn:${cfg.publicDomain}:${turnPort}?transport=udp`;
  process.env.TURN_LOCAL_PORT ??= String(turnPort);
  // O relay confere a validade também nas renovações: cobre sessões longas.
  process.env.TURN_TTL_SEC ??= String(24 * 3600);
}
if (cfg.turnUrls) process.env.TURN_URLS ??= cfg.turnUrls;
if (cfg.turnSecret) process.env.TURN_SECRET ??= cfg.turnSecret;
if (publicUrl) {
  // Anunciado na descoberta da rede local: os apps aprendem o endereço da internet sozinhos.
  process.env.BREAKDESK_PUBLIC_URL ??= publicUrl;
  // Acessos pela internet chegam pelo proxy HTTPS local: confia no X-Forwarded-For dele.
  process.env.TRUST_PROXY ??= '127.0.0.1';
}

/** Confere antes de abrir o banco: a mensagem do sistema (EADDRINUSE) não diz o que fazer. */
function portBusy(p) {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', (e) => resolve(e.code === 'EADDRINUSE'));
    s.listen(p, '0.0.0.0', () => s.close(() => resolve(false)));
  });
}

const ips = Object.values(networkInterfaces())
  .flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal)
  .map((i) => i.address);

console.log('');
console.log('  ███ Servidor BreakDesk ███');
console.log('');
if (await portBusy(port)) {
  console.log(`  ERRO: a porta ${port} já está em uso por outro programa neste computador.`);
  console.log('  - Se o "Servidor BreakDesk" já estiver aberto em outra janela, use aquela.');
  console.log('  - Se o "Servidor Nexo" (versão antiga) estiver aberto, feche-o e desinstale o Nexo.');
  process.exit(1);
}
await import(pathToFileURL(path.join(here, 'dist', 'index.js')).href);
console.log(`  Servidor rodando na porta ${port}. Deixe esta janela aberta.`);
console.log('');
console.log('  Neste computador, use no app:   http://localhost:' + port);
for (const ip of ips) console.log('  Em outros computadores da rede: http://' + ip + ':' + port);
console.log('');
if (publicUrl) console.log('  Pela internet (de qualquer lugar): ' + publicUrl);
console.log('');
console.log('  Para parar: feche esta janela ou pressione Ctrl+C.');
console.log('');

if (publicUrl) {
  const log = (m) => console.log('  [internet] ' + m);
  const relay = ownRelay
    ? startRelay({ bin: relayBin, secret: process.env.TURN_SECRET, realm: cfg.publicDomain, port: turnPort, log })
    : null;
  let publicIp = '';
  const onPublicIp = (ip) => {
    publicIp = ip;
    relay?.setPublicIp(ip);
  };
  // Abre as portas no roteador e renova antes de a validade (2 h) acabar. Só escreve na janela
  // quando a situação muda. `"upnp": false` no config.json desliga.
  const ports = [{ port: Number(cfg.httpsPort || 443), protocol: 'TCP' }];
  if (ownRelay) ports.push({ port: turnPort, protocol: 'UDP' });
  let last = '';
  const routerPorts = async () => {
    const { lines } = explain(await openPorts(ports), publicIp, ports);
    if (lines.join() !== last) lines.forEach(log);
    last = lines.join();
  };
  startInternet({ cfg, dataDir, localPort: port, onPublicIp, log }).then(
    async () => {
      log('Pronto neste PC: ' + publicUrl);
      if (cfg.upnp !== false) {
        await routerPorts();
        setInterval(routerPorts, 50 * 60_000).unref();
      }
      log(`Teste no celular com o Wi-Fi desligado: ${publicUrl}/healthz`);
    },
    (e) => {
      log('Acesso pela internet indisponível: ' + e.message);
      log('A rede local continua funcionando normalmente.');
    },
  );
}
