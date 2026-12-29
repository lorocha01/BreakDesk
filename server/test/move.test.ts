import { expect, it } from 'vitest';
import { createDb, type Db } from '../src/db.js';
import { moveData } from '../src/move.js';
import { migrate } from '../src/migrate.js';
import { api, newDevice, startServer } from './helpers.js';

const memory = async () => {
  const db = createDb('pglite:memory://');
  await migrate(db);
  return db;
};
const content = async (db: Db) => {
  const all: Record<string, unknown[]> = {};
  for (const t of ['org_units', 'users', 'devices', 'sessions', 'audit_log'])
    all[t] = (await db.query(`SELECT t::text AS r FROM ${t} t ORDER BY 1`)).rows;
  return all;
};

it('mudar de servidor mantém IDs, contas, histórico e logins', async () => {
  const pc = await memory();
  const a = await startServer({}, pc);
  const one = await newDevice(a.base, 'PC "um"');
  const two = await newDevice(a.base, 'PC dois');
  const account = { email: 'ana@exemplo.com', password: 'uma-senha-longa-1', displayName: 'Ana' };
  expect((await api(a.base, 'POST', '/api/v1/auth/register', account)).status).toBe(201);
  await a.close();
  await pc.query(
    `INSERT INTO sessions (id, viewer_id, host_id, mode, status, permissions, loss_avg_pct)
     VALUES (gen_random_uuid(), $1, $2, 'password', 'ended', '{"control":true}', 1.5)`,
    [one.deviceId, two.deviceId],
  );

  // O servidor novo pode ter sido testado antes da mudança: o que havia nele sai.
  const vps = await memory();
  const b = await startServer({}, vps);
  const old = await newDevice(b.base, 'Teste');
  await b.close();

  const copied = await moveData(pc, vps);
  expect(copied).toMatchObject({ devices: 2, users: 1, sessions: 1 });
  expect(copied.audit_log).toBeGreaterThan(0);
  expect(await content(vps)).toEqual(await content(pc));

  const c = await startServer({}, vps);
  const again = await api(c.base, 'POST', '/api/v1/devices/register', {
    publicKey: one.publicKey, name: 'PC "um"', os: 'Windows 11', appVersion: '0.14.0',
  });
  expect(again.body.deviceId).toBe(one.deviceId);
  // Um acesso liberado antes da mudança continua valendo: o JWT_SECRET vai junto.
  expect((await api(c.base, 'GET', '/api/v1/sessions', undefined, one.token)).status).toBe(200);
  expect((await api(c.base, 'POST', '/api/v1/auth/login', { ...account, displayName: undefined })).status).toBe(200);
  const gone = await api(c.base, 'GET', `/api/v1/devices/${old.deviceId}/public`, undefined, one.token);
  expect(gone.status).toBe(404);
  await c.close();
}, 60_000);

it('uma falha no meio não deixa o servidor novo pela metade', async () => {
  const pc = await memory();
  const vps = await memory();
  const b = await startServer({}, vps);
  await newDevice(b.base, 'Já estava aqui');
  await b.close();
  const before = await content(vps);
  const broken: Db = {
    ...pc,
    query: (sql, p) => (/FROM sessions/.test(sql) ? Promise.reject(new Error('disco')) : pc.query(sql, p)),
  };
  await expect(moveData(broken, vps)).rejects.toThrow('disco');
  expect(await content(vps)).toEqual(before);
}, 60_000);
