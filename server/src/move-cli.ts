// Traz para este servidor os dados do servidor que rodava num PC:
//   node dist/move-cli.js <pasta "db" copiada do PC>
import { existsSync } from 'node:fs';
import { cp, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { moveData } from './move.js';

const source = process.argv[2] ?? '';
if (!existsSync(path.join(source, 'PG_VERSION'))) {
  console.error(`Não encontrei o banco do BreakDesk em "${source}".`);
  process.exit(1);
}
const to = createDb(loadConfig().databaseUrl);
try {
  // Abrir o banco grava nele: trabalha numa cópia, e a pasta trazida do PC fica intacta. A cópia
  // some junto com o contêiner (instalar-servidor.sh usa "docker compose run --rm").
  const work = path.join(await mkdtemp(path.join(os.tmpdir(), 'breakdesk-')), 'db');
  await cp(source, work, { recursive: true });
  const from = createDb('pglite:' + work);
  const n = await moveData(from, to);
  await from.end();
  console.log(`Trazidos: ${n.devices} computadores, ${n.users} contas e ${n.sessions} acessos do histórico.`);
} catch (e) {
  console.error('Não consegui trazer os dados: ' + (e as Error).message);
  process.exitCode = 1;
} finally {
  await to.end();
}
