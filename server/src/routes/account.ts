import { hash, verify } from '@node-rs/argon2';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { requireAuth, requireUser, type Role } from '../context.js';
import { HttpError } from '../errors.js';
import { isSameMachine } from '../net.js';
import { SlidingWindowLimiter } from '../ratelimit.js';

export const ARGON = { memoryCost: 19456, timeCost: 2, parallelism: 1 } as const; // OWASP (argon2id)

export const Email = z.string().trim().toLowerCase().max(254).pipe(z.email('E-mail inválido.'));
export const UserPassword = z.string().min(10, 'A senha deve ter ao menos 10 caracteres.').max(256);
const RegisterBody = z.object({
  email: Email,
  password: UserPassword,
  displayName: z.string().trim().min(1).max(80),
});
const LoginBody = z.object({ email: Email, password: z.string().min(1).max(256) });

export interface UserRow {
  id: string;
  email: string;
  display_name: string;
  created_at: Date;
  password_hash: string;
  role: Role;
  active: boolean;
  unit_id: string | null;
  last_login_at: Date | null;
}
export const USER_COLS = 'id, email, display_name, created_at, password_hash, role, active, unit_id, last_login_at';
export const publicUser = (u: UserRow) => ({
  id: u.id,
  email: u.email,
  displayName: u.display_name,
  role: u.role,
  active: u.active,
  unitId: u.unit_id,
  createdAt: u.created_at,
  lastLoginAt: u.last_login_at,
});

export async function accountRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db, cfg, audit, tokens, hub } = ctx;
  const failures = new SlidingWindowLimiter(cfg.loginMaxFailures, cfg.loginWindowMs);
  const ipFailures = new SlidingWindowLimiter(cfg.loginMaxFailuresPerIp, cfg.loginWindowMs);
  const registerLimiter = new SlidingWindowLimiter(cfg.registerPerHour, 3600_000);
  // Hash fictício para equalizar o tempo quando o e-mail não existe.
  const dummyHash = await hash('breakdesk-dummy-password-for-timing', ARGON);
  app.addHook('onClose', async () => {
    failures.close();
    ipFailures.close();
    registerLimiter.close();
  });

  /**
   * Cadastro. A primeira conta do servidor vira administradora (bootstrap), por isso só pode ser
   * criada no próprio computador do servidor: pela internet, seria de quem chegasse antes. Depois o
   * cadastro só fica aberto com ALLOW_SELF_REGISTER=true; caso contrário, contas são criadas
   * pelo administrador (POST /admin/users).
   */
  app.post('/auth/register', async (req, reply) => {
    const body = RegisterBody.parse(req.body);
    if (!registerLimiter.take(`user:${req.ip}`)) throw new HttpError(429, 'RATE_LIMITED', 'Muitos cadastros a partir deste endereço.');
    const passwordHash = await hash(body.password, ARGON);
    // Serializa o bootstrap: sem isso, dois cadastros simultâneos num servidor novo virariam admins.
    const client = await db.connect();
    let u: UserRow | undefined;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(4242001)');
      const any = await client.query('SELECT 1 FROM users LIMIT 1');
      const first = !any.rowCount;
      if (!first && !cfg.allowSelfRegister) {
        await client.query('ROLLBACK');
        throw new HttpError(403, 'REGISTRATION_CLOSED', 'Cadastro fechado. Peça uma conta ao administrador.');
      }
      if (first && !isSameMachine(req.raw)) {
        await client.query('ROLLBACK');
        throw new HttpError(403, 'SETUP_LOCAL_ONLY', 'A primeira conta só pode ser criada no próprio computador do servidor.');
      }
      const r = await client.query<UserRow>(
        `INSERT INTO users (email, password_hash, display_name, role) VALUES ($1,$2,$3,$4)
         ON CONFLICT DO NOTHING RETURNING ${USER_COLS}`,
        [body.email, passwordHash, body.displayName, first ? 'admin' : 'technician'],
      );
      u = r.rows[0];
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    if (!u) throw new HttpError(409, 'EMAIL_TAKEN', 'E-mail já cadastrado.');
    await audit.write({ event: 'user_register', actorUser: u.id, ip: req.ip, detail: { role: u.role } });
    const { token } = await tokens.issue('user', u.id);
    reply.code(201);
    return { user: publicUser(u), token };
  });

  app.post('/auth/login', async (req) => {
    const body = LoginBody.parse(req.body);
    const key = `${body.email}|${req.ip}`;
    // Conta a tentativa antes de conferir a senha: pedidos simultâneos não escapam do limite.
    const allowed = !ipFailures.blocked(req.ip) && failures.take(key);
    if (!allowed) {
      await audit.write({ event: 'user_login_blocked', ip: req.ip, detail: { email: body.email } });
      throw new HttpError(429, 'LOCKED', 'Muitas tentativas. Tente novamente mais tarde.', {
        'retry-after': String(Math.max(failures.retryAfterSec(key), ipFailures.blocked(req.ip) ? ipFailures.retryAfterSec(req.ip) : 0)),
      });
    }
    const r = await db.query<UserRow>(`SELECT ${USER_COLS} FROM users WHERE lower(email)=$1`, [body.email]);
    const u = r.rows[0];
    const ok = await verify(u?.password_hash ?? dummyHash, body.password).catch(() => false);
    if (!u || !ok) {
      ipFailures.hit(req.ip);
      await audit.write({ event: 'user_login_failed', actorUser: u?.id ?? null, ip: req.ip, detail: { email: body.email } });
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'E-mail ou senha incorretos.');
    }
    failures.reset(key);
    if (!u.active) {
      await audit.write({ event: 'user_login_disabled', actorUser: u.id, ip: req.ip });
      throw new HttpError(403, 'ACCOUNT_DISABLED', 'Conta desativada pelo administrador.');
    }
    await db.query('UPDATE users SET last_login_at=now() WHERE id=$1', [u.id]);
    await audit.write({ event: 'user_login', actorUser: u.id, ip: req.ip });
    const { token } = await tokens.issue('user', u.id);
    return { user: publicUser(u), token };
  });

  app.get('/me', async (req) => {
    const { id } = await requireUser(ctx, req);
    const r = await db.query<UserRow>(`SELECT ${USER_COLS} FROM users WHERE id=$1`, [id]);
    return { user: publicUser(r.rows[0]!) };
  });

  app.post('/account/devices/link', async (req) => {
    const deviceId = await requireAuth(ctx, req, 'device');
    const { userToken } = z.object({ userToken: z.string().min(10).max(2048) }).parse(req.body);
    const userId = await tokens.verify(userToken, 'user');
    if (!userId) throw new HttpError(401, 'UNAUTHORIZED', 'Token de usuário inválido.');
    const active = await db.query('SELECT 1 FROM users WHERE id=$1 AND active', [userId]);
    if (!active.rowCount) throw new HttpError(403, 'ACCOUNT_DISABLED', 'Conta inexistente ou desativada.');
    await db.query('UPDATE devices SET user_id=$2 WHERE id=$1', [deviceId, userId]);
    await audit.write({ event: 'device_linked', actorDevice: deviceId, actorUser: userId, ip: req.ip });
    return { ok: true };
  });

  app.get('/account/devices', async (req) => {
    const { id: userId } = await requireUser(ctx, req);
    const r = await db.query<{ id: string; name: string; os: string; fingerprint: string; last_seen_at: Date | null }>(
      'SELECT id, name, os, fingerprint, last_seen_at FROM devices WHERE user_id=$1 ORDER BY last_seen_at DESC NULLS LAST',
      [userId],
    );
    return {
      devices: r.rows.map((d) => ({
        deviceId: d.id,
        name: d.name,
        os: d.os,
        fingerprint: d.fingerprint,
        online: hub.isOnline(d.id),
        lastSeenAt: d.last_seen_at,
      })),
    };
  });

  app.delete('/account/devices/:id', async (req) => {
    const { id: userId } = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().regex(/^[1-9][0-9]{8}$/) }).parse(req.params);
    const r = await db.query('UPDATE devices SET user_id=NULL WHERE id=$1 AND user_id=$2', [id, userId]);
    if (!r.rowCount) throw new HttpError(404, 'NOT_FOUND', 'Dispositivo não vinculado a esta conta.');
    await audit.write({ event: 'device_unlinked', actorUser: userId, subjectDevice: id, ip: req.ip });
    return { ok: true };
  });
}
