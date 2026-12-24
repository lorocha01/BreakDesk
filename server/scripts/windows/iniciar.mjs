// Inicializador do servidor Nexo para Windows (pacote portátil).
// - Banco PostgreSQL embutido (PGlite) em .\dados\db — nada para instalar.
// - Gera e guarda um JWT_SECRET forte em .\dados\config.json na primeira execução.
// - Mostra os endereços que os apps devem usar em Configurações → Geral → Servidor.
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { publicUrlOf, startInternet } from './internet.mjs';
import { startRelay } from './relay.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
// Dados graváveis pelo usuário (a pasta de instalação em Arquivos de Programas é só leitura).
const dataDir =
  process.env.NEXO_DATA_DIR ||
  (process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Nexo', 'Servidor')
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
process.env.NEXO_INSTANCE_ID ??= cfg.instanceId;
process.env.LOG_LEVEL ??= 'warn';
const publicUrl = publicUrlOf(cfg);
// Relay próprio (nexo-relay), só com acesso pela internet ligado. Quem definir `turnUrls` e
// `turnSecret` no config.json usa um TURN externo no lugar dele.
const relayBin = process.env.NEXO_RELAY_BIN || path.join(here, 'nexo-relay.exe');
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
  process.env.NEXO_PUBLIC_URL ??= publicUrl;
  // Acessos pela internet chegam pelo proxy HTTPS local: confia no X-Forwarded-For dele.
  process.env.TRUST_PROXY ??= '127.0.0.1';
}

const ips = Object.values(networkInterfaces())
  .flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal)
  .map((i) => i.address);

console.log('');
console.log('  ███ Servidor Nexo ███');
console.log('');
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
  startInternet({ cfg, dataDir, localPort: port, onPublicIp: (ip) => relay?.setPublicIp(ip), log }).then(
    () => log('Pronto: ' + publicUrl),
    (e) => {
      log('Acesso pela internet indisponível: ' + e.message);
      log('A rede local continua funcionando normalmente.');
    },
  );
}
