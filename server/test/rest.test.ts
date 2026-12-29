import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '../src/db.js';
import { isLocalNetwork } from '../src/discovery.js';
import { clientIp } from '../src/net.js';
import { purgeOld } from '../src/retention.js';
import { api, newDevice, newKeyPair, startServer, type TestServer } from './helpers.js';

let srv: TestServer;
beforeAll(async () => {
  srv = await startServer();
});
afterAll(async () => {
  await srv.close();
});

describe('saúde e cabeçalhos', () => {
  it('GET /healthz', async () => {
    const r = await api(srv.base, 'GET', '/healthz');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('x-frame-options')).toBe('DENY');
  });

  it('sessões abertas só são informadas ao próprio PC', async () => {
    const here = await api(srv.base, 'GET', '/local/sessions');
    expect(here.body).toEqual({ sessions: 0 });
    const outside = await fetch(`${srv.base}/local/sessions`, { headers: { 'x-forwarded-for': '203.0.113.9' } });
    expect(outside.status).toBe(404);
  });

  it('CORS permite origem do Tauri e recusa desconhecida', async () => {
    const ok = await fetch(`${srv.base}/healthz`, { headers: { origin: 'tauri://localhost' } });
    expect(ok.headers.get('access-control-allow-origin')).toBe('tauri://localhost');
    const bad = await fetch(`${srv.base}/healthz`, { headers: { origin: 'https://evil.example' } });
    expect(bad.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('identidade do dispositivo', () => {
  it('registro é idempotente por chave pública e gera ID de 9 dígitos + fingerprint', async () => {
    const kp = newKeyPair();
    const a = await api(srv.base, 'POST', '/api/v1/devices/register', { publicKey: kp.publicKey, name: 'A', os: 'Windows', appVersion: '1' });
    expect(a.status).toBe(200);
    expect(a.body.deviceId).toMatch(/^[1-9]\d{8}$/);
    expect(a.body.fingerprint).toMatch(/^([0-9A-F]{4}:){7}[0-9A-F]{4}$/);
    const b = await api(srv.base, 'POST', '/api/v1/devices/register', { publicKey: kp.publicKey, name: 'A2', os: 'Windows', appVersion: '2' });
    expect(b.body).toEqual(a.body);
  });

  it('rejeita chave pública inválida', async () => {
    const r = await api(srv.base, 'POST', '/api/v1/devices/register', { publicKey: Buffer.alloc(31).toString('base64') + 'AAAAAAAA', name: 'x' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('BAD_REQUEST');
  });

  it('desafio/resposta: assinatura válida emite token; inválida e reutilizada falham', async () => {
    const kp = newKeyPair();
    const { body: reg } = await api(srv.base, 'POST', '/api/v1/devices/register', { publicKey: kp.publicKey, name: 'B' });

    const ch1 = await api(srv.base, 'POST', '/api/v1/auth/device/challenge', { deviceId: reg.deviceId });
    expect(ch1.status).toBe(200);
    const bad = await api(srv.base, 'POST', '/api/v1/auth/device/token', {
      challengeId: ch1.body.challengeId,
      deviceId: reg.deviceId,
      signature: newKeyPair().sign(`breakdesk-auth-v1:${ch1.body.nonce}:${reg.deviceId}`),
    });
    expect(bad.status).toBe(401);
    expect(bad.body.error).toBe('INVALID_SIGNATURE');

    const ch2 = await api(srv.base, 'POST', '/api/v1/auth/device/challenge', { deviceId: reg.deviceId });
    const sig = kp.sign(`breakdesk-auth-v1:${ch2.body.nonce}:${reg.deviceId}`);
    const ok = await api(srv.base, 'POST', '/api/v1/auth/device/token', { challengeId: ch2.body.challengeId, deviceId: reg.deviceId, signature: sig });
    expect(ok.status).toBe(200);
    expect(typeof ok.body.token).toBe('string');
    expect(new Date(ok.body.expiresAt).getTime()).toBeGreaterThan(Date.now() + 11 * 3600_000);

    const reused = await api(srv.base, 'POST', '/api/v1/auth/device/token', { challengeId: ch2.body.challengeId, deviceId: reg.deviceId, signature: sig });
    expect(reused.status).toBe(401);
    expect(reused.body.error).toBe('INVALID_CHALLENGE');
  });

  it('desafio para dispositivo inexistente → 404', async () => {
    const r = await api(srv.base, 'POST', '/api/v1/auth/device/challenge', { deviceId: '100000000' });
    expect(r.status).toBe(404);
  });

  it('PATCH /devices/me, GET /devices/:id/public e recusa de token ausente', async () => {
    const d = await newDevice(srv.base, 'Original');
    expect((await api(srv.base, 'PATCH', '/api/v1/devices/me', { name: 'Renomeado' })).status).toBe(401);
    expect((await api(srv.base, 'PATCH', '/api/v1/devices/me', { name: 'Renomeado' }, d.token)).status).toBe(200);
    const other = await newDevice(srv.base);
    const p = await api(srv.base, 'GET', `/api/v1/devices/${d.deviceId}/public`, undefined, other.token);
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ deviceId: d.deviceId, name: 'Renomeado', publicKey: d.publicKey, fingerprint: d.fingerprint, online: false });
  });

  it('com relay local, quem está na rede usa o endereço interno e quem vem pelo proxy, o público', async () => {
    const s = await startServer({ turnLocalPort: 3478, turnUrls: ['turn:casa.duckdns.org:3478?transport=udp'], trustProxy: '127.0.0.1' });
    try {
      const d = await newDevice(s.base);
      const ice = async (headers: Record<string, string> = {}) => {
        const r = await fetch(`${s.base}/api/v1/ice`, { headers: { authorization: `Bearer ${d.token}`, ...headers } });
        const { iceServers } = (await r.json()) as any;
        return iceServers.find((x: any) => x.username).urls;
      };
      expect(await ice()).toEqual(['turn:127.0.0.1:3478?transport=udp']);
      expect(await ice({ 'x-forwarded-for': '177.10.20.30' })).toEqual(['turn:casa.duckdns.org:3478?transport=udp']);
    } finally {
      await s.close();
    }
  });

  it('GET /ice gera credenciais TURN efêmeras no formato do coturn', async () => {
    const d = await newDevice(srv.base);
    const r = await api(srv.base, 'GET', '/api/v1/ice', undefined, d.token);
    expect(r.status).toBe(200);
    expect(r.body.ttl).toBe(6 * 3600);
    const turn = r.body.iceServers.find((s: any) => s.username);
    expect(r.body.iceServers[0].urls).toEqual(['stun:stun.l.google.com:19302']);
    const [exp, id] = turn.username.split(':');
    expect(id).toBe(d.deviceId);
    expect(Number(exp)).toBeGreaterThan(Date.now() / 1000 + 5 * 3600);
    expect(turn.credential).toBe(createHmac('sha1', 'test-turn-secret-0123456789').update(turn.username).digest('base64'));
  });
});

const email = `ana.${Date.now()}@exemplo.com`;
/** Token da primeira conta (administradora), obtido no cadastro. */
let userToken = '';

describe('contas de usuário', () => {
  it('a primeira conta (administradora) só pode ser criada no próprio computador do servidor', async () => {
    const body = JSON.stringify({ email: 'invasor@exemplo.com', password: 'senha-forte-123', displayName: 'X' });
    // Como chega pelo proxy HTTPS: conexão local com o IP de quem está na internet.
    const r = await fetch(`${srv.base}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '177.10.20.30' },
      body,
    });
    expect(r.status).toBe(403);
    expect((await r.json()).error).toBe('SETUP_LOCAL_ONLY');
  });

  it('a primeira conta vira administradora; depois o cadastro fecha', async () => {
    const r = await api(srv.base, 'POST', '/api/v1/auth/register', { email: email.toUpperCase(), password: 'senha-forte-123', displayName: 'Ana' });
    expect(r.status).toBe(201);
    expect(r.body.user).toMatchObject({ email, role: 'admin', active: true, unitId: null });
    expect(r.body.user.passwordHash).toBeUndefined();
    userToken = r.body.token;
    const closed = await api(srv.base, 'POST', '/api/v1/auth/register', { email: `b${email}`, password: 'outra-senha-123', displayName: 'Bia' });
    expect(closed.status).toBe(403);
    expect(closed.body.error).toBe('REGISTRATION_CLOSED');
    const weak = await api(srv.base, 'POST', '/api/v1/auth/register', { email: `x${email}`, password: 'curta', displayName: 'X' });
    expect(weak.status).toBe(400);
  });

  it('com ALLOW_SELF_REGISTER, novas contas entram como técnico; e-mail duplicado é 409', async () => {
    const open = await startServer({ allowSelfRegister: true });
    try {
      const dup = await api(open.base, 'POST', '/api/v1/auth/register', { email, password: 'outra-senha-123', displayName: 'Ana' });
      expect(dup.status).toBe(409);
      const t = await api(open.base, 'POST', '/api/v1/auth/register', { email: `tec.${email}`, password: 'senha-forte-456', displayName: 'Téc' });
      expect(t.status).toBe(201);
      expect(t.body.user.role).toBe('technician');
    } finally {
      await open.close();
    }
  });

  it('login, /me e confusão de tipo de token', async () => {
    const r = await api(srv.base, 'POST', '/api/v1/auth/login', { email, password: 'senha-forte-123' });
    expect(r.status).toBe(200);
    const me = await api(srv.base, 'GET', '/api/v1/me', undefined, r.body.token);
    expect(me.body.user).toMatchObject({ displayName: 'Ana', role: 'admin' });
    expect(me.body.user.lastLoginAt).not.toBeNull();
    const d = await newDevice(srv.base);
    expect((await api(srv.base, 'GET', '/api/v1/me', undefined, d.token)).status).toBe(401);
    expect((await api(srv.base, 'GET', '/api/v1/ice', undefined, r.body.token)).status).toBe(401);
  });

  it('vincular, listar e desvincular dispositivos da conta', async () => {
    const d = await newDevice(srv.base, 'Notebook');
    expect((await api(srv.base, 'POST', '/api/v1/account/devices/link', { userToken }, d.token)).status).toBe(200);
    const list = await api(srv.base, 'GET', '/api/v1/account/devices', undefined, userToken);
    expect(list.body.devices.map((x: any) => x.deviceId)).toContain(d.deviceId);
    expect((await api(srv.base, 'DELETE', `/api/v1/account/devices/${d.deviceId}`, undefined, userToken)).status).toBe(200);
    expect((await api(srv.base, 'DELETE', `/api/v1/account/devices/${d.deviceId}`, undefined, userToken)).status).toBe(404);
  });

  it('tentativas simultâneas e e-mails variados não escapam do limite de login', async () => {
    const s = await startServer({ loginMaxFailuresPerIp: 8 });
    const login = (e: string) => api(s.base, 'POST', '/api/v1/auth/login', { email: e, password: 'errada-xxxxx' }).then((r) => r.status);
    try {
      const burst = await Promise.all(Array.from({ length: 12 }, () => login('alvo@exemplo.com')));
      expect(burst.filter((c) => c === 401)).toHaveLength(5);
      const spray = [];
      for (let i = 0; i < 6; i++) spray.push(await login(`pessoa${i}@exemplo.com`));
      expect(spray).toEqual([401, 401, 401, 429, 429, 429]);
    } finally {
      await s.close();
    }
  });

  it('bloqueia após 5 falhas de login (mesmo com a senha correta depois)', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await api(srv.base, 'POST', '/api/v1/auth/login', { email, password: `errada-${i}-xxxxx` });
      expect(r.status).toBe(401);
    }
    const locked = await api(srv.base, 'POST', '/api/v1/auth/login', { email, password: 'senha-forte-123' });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});

describe('administração: unidades, usuários e dispositivos', () => {
  const tag = Date.now();
  let admin = '';
  let tech = '';
  let techId = '';
  let auditor = '';
  let unitId = '';
  const login = async (email: string, password: string) => (await api(srv.base, 'POST', '/api/v1/auth/login', { email, password })).body.token as string;

  beforeAll(async () => {
    const users = await api(srv.base, 'GET', '/api/v1/admin/users');
    expect(users.status).toBe(401);
    // A administradora é a primeira conta do banco, criada no bloco "contas de usuário".
  });

  it('admin cria unidade e usuários; nomes de unidade são únicos', async () => {
    // O login dela fica bloqueado pelo teste de força bruta acima; o token do cadastro continua válido.
    admin = userToken;
    const u = await api(srv.base, 'POST', '/api/v1/admin/units', { name: `Matriz ${tag}` }, admin);
    expect(u.status).toBe(201);
    unitId = u.body.unit.id;
    expect((await api(srv.base, 'POST', '/api/v1/admin/units', { name: `matriz ${tag}` }, admin)).status).toBe(409);

    const t = await api(srv.base, 'POST', '/api/v1/admin/users', { email: `tec${tag}@exemplo.com`, displayName: 'Téc', password: 'senha-tecnico-1', unitId }, admin);
    expect(t.status).toBe(201);
    expect(t.body.user).toMatchObject({ role: 'technician', unitId, active: true });
    techId = t.body.user.id;
    const a = await api(srv.base, 'POST', '/api/v1/admin/users', { email: `aud${tag}@exemplo.com`, displayName: 'Aud', password: 'senha-auditor-1', role: 'auditor' }, admin);
    expect(a.status).toBe(201);
    expect((await api(srv.base, 'POST', '/api/v1/admin/users', { email: `x${tag}@exemplo.com`, displayName: 'X', password: 'senha-xxxxxxx-1', unitId: '00000000-0000-4000-8000-000000000000' }, admin)).status).toBe(400);
    tech = await login(`tec${tag}@exemplo.com`, 'senha-tecnico-1');
    auditor = await login(`aud${tag}@exemplo.com`, 'senha-auditor-1');

    const units = await api(srv.base, 'GET', '/api/v1/admin/units', undefined, tech);
    expect(units.body.units.find((x: any) => x.id === unitId)).toMatchObject({ users: 1, devices: 0 });
  });

  it('permissões por papel: técnico não administra; auditor só lê', async () => {
    expect((await api(srv.base, 'GET', '/api/v1/admin/users', undefined, tech)).status).toBe(403);
    expect((await api(srv.base, 'POST', '/api/v1/admin/units', { name: `T ${tag}` }, tech)).status).toBe(403);
    expect((await api(srv.base, 'GET', '/api/v1/admin/users', undefined, auditor)).status).toBe(200);
    expect((await api(srv.base, 'GET', '/api/v1/admin/sessions', undefined, auditor)).status).toBe(200);
    expect((await api(srv.base, 'GET', '/api/v1/admin/audit?limit=5', undefined, auditor)).status).toBe(200);
    expect((await api(srv.base, 'PATCH', `/api/v1/admin/users/${techId}`, { active: false }, auditor)).status).toBe(403);
    const d = await newDevice(srv.base);
    expect((await api(srv.base, 'GET', '/api/v1/admin/users', undefined, d.token)).status).toBe(401);
  });

  it('dispositivos: lista com dados extras e atribuição de unidade', async () => {
    const kp = newKeyPair();
    const reg = await api(srv.base, 'POST', '/api/v1/devices/register', { publicKey: kp.publicKey, name: 'PC Recepção', os: 'Windows 11', osUser: 'recepcao' });
    const id = reg.body.deviceId;
    expect((await api(srv.base, 'PATCH', `/api/v1/admin/devices/${id}`, { displayName: 'Recepção 01', unitId }, admin)).status).toBe(200);
    const list = await api(srv.base, 'GET', '/api/v1/admin/devices', undefined, auditor);
    expect(list.body.devices.find((x: any) => x.deviceId === id)).toMatchObject({ displayName: 'Recepção 01', osUser: 'recepcao', unitId, online: false });
    expect((await api(srv.base, 'PATCH', '/api/v1/admin/devices/100000001', { displayName: 'x' }, admin)).status).toBe(404);
  });

  it('desativar conta corta o acesso na hora; o último admin é protegido', async () => {
    expect((await api(srv.base, 'PATCH', `/api/v1/admin/users/${techId}`, { active: false }, admin)).status).toBe(200);
    const me = await api(srv.base, 'GET', '/api/v1/me', undefined, tech);
    expect(me.status).toBe(403);
    expect(me.body.error).toBe('ACCOUNT_DISABLED');
    expect((await api(srv.base, 'POST', '/api/v1/auth/login', { email: `tec${tag}@exemplo.com`, password: 'senha-tecnico-1' })).status).toBe(403);
    // Reativar e redefinir a senha.
    expect((await api(srv.base, 'PATCH', `/api/v1/admin/users/${techId}`, { active: true, password: 'nova-senha-tec-1', unitId: null }, admin)).status).toBe(200);
    expect((await api(srv.base, 'POST', '/api/v1/auth/login', { email: `tec${tag}@exemplo.com`, password: 'nova-senha-tec-1' })).status).toBe(200);

    const meAdmin = await api(srv.base, 'GET', '/api/v1/me', undefined, admin);
    const last = await api(srv.base, 'PATCH', `/api/v1/admin/users/${meAdmin.body.user.id}`, { role: 'technician' }, admin);
    expect(last.status).toBe(409);
    expect(last.body.error).toBe('LAST_ADMIN');
    expect((await api(srv.base, 'PATCH', `/api/v1/admin/users/${meAdmin.body.user.id}`, { active: false }, admin)).status).toBe(409);

    const audit = await api(srv.base, 'GET', '/api/v1/admin/audit?limit=50', undefined, admin);
    const events = audit.body.events.map((e: any) => e.event);
    expect(events).toEqual(expect.arrayContaining(['unit_created', 'user_created', 'user_updated', 'device_updated']));
    const upd = audit.body.events.find((e: any) => e.event === 'user_updated' && e.detail.passwordReset);
    expect(JSON.stringify(upd.detail)).not.toContain('nova-senha');
  });

  it('excluir unidade deixa usuários e dispositivos sem unidade', async () => {
    expect((await api(srv.base, 'DELETE', `/api/v1/admin/units/${unitId}`, undefined, admin)).status).toBe(200);
    expect((await api(srv.base, 'DELETE', `/api/v1/admin/units/${unitId}`, undefined, admin)).status).toBe(404);
    const list = await api(srv.base, 'GET', '/api/v1/admin/devices', undefined, admin);
    expect(list.body.devices.every((d: any) => d.unitId !== unitId)).toBe(true);
  });
});

describe('limite de registro por IP', () => {
  it('retorna 429 após o limite', async () => {
    const s = await startServer({ registerPerHour: 3 });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) {
        codes.push((await api(s.base, 'POST', '/api/v1/devices/register', { publicKey: newKeyPair().publicKey, name: 'x' })).status);
      }
      expect(codes).toEqual([200, 200, 200, 429]);
    } finally {
      await s.close();
    }
  });
});

describe('privacidade', () => {
  it('consulta de dispositivos tem limite: não dá para varrer os IDs', async () => {
    const s = await startServer();
    try {
      const d = await newDevice(s.base);
      const codes = await Promise.all(Array.from({ length: 70 }, () => api(s.base, 'GET', `/api/v1/devices/${d.deviceId}/public`, undefined, d.token).then((r) => r.status)));
      expect(codes.filter((c) => c === 200)).toHaveLength(60);
      expect(codes.filter((c) => c === 429)).toHaveLength(10);
    } finally {
      await s.close();
    }
  });

  it('apaga auditoria e histórico antigos, e só eles', async () => {
    const db = createDb(process.env.DATABASE_URL!);
    try {
      await db.query("INSERT INTO audit_log (at, event, ip) VALUES (now() - interval '191 days', 'teste.velho', '1.2.3.4'), (now() - interval '189 days', 'teste.recente', '1.2.3.4')");
      await purgeOld(db, 190);
      const left = await db.query<{ event: string }>("SELECT event FROM audit_log WHERE event LIKE 'teste.%'");
      expect(left.rows.map((r) => r.event)).toEqual(['teste.recente']);
    } finally {
      await db.query("DELETE FROM audit_log WHERE event LIKE 'teste.%'");
      await db.end();
    }
  });

  it('a descoberta só responde à rede local', () => {
    for (const ip of ['192.168.0.10', '10.1.2.3', '172.20.0.1', '127.0.0.1']) expect(isLocalNetwork(ip), ip).toBe(true);
    for (const ip of ['177.10.20.30', '172.32.0.1', '8.8.8.8']) expect(isLocalNetwork(ip), ip).toBe(false);
  });

  it('só um proxy confiável pode dizer qual é o IP do cliente', () => {
    const req = (peer: string, xf?: string) => ({ socket: { remoteAddress: peer }, headers: xf ? { 'x-forwarded-for': xf } : {} }) as any;
    const ip = (trustProxy: boolean | string, peer: string, xf?: string) => clientIp({ trustProxy }, req(peer, xf));
    expect(ip('127.0.0.1', '::ffff:127.0.0.1', '177.10.20.30')).toBe('177.10.20.30');
    expect(ip('127.0.0.1', '192.168.0.9', '1.1.1.1')).toBe('192.168.0.9');
    expect(ip('127.0.0.1', '127.0.0.1', '1.1.1.1, 177.10.20.30')).toBe('177.10.20.30');
    expect(ip('10.0.0.0/8', '10.0.0.2', '177.10.20.30, 10.0.0.3')).toBe('177.10.20.30');
    expect(ip(false, '127.0.0.1', '1.1.1.1')).toBe('127.0.0.1');
    expect(ip(true, '172.18.0.4', '177.10.20.30')).toBe('177.10.20.30');
  });
});
