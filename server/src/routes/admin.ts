import { hash } from '@node-rs/argon2';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext, Role } from '../context.js';
import { requireUser, ROLES } from '../context.js';
import type { DbClient } from '../db.js';
import { HttpError } from '../errors.js';
import { METRIC_COLS, publicMetrics } from '../sessionMetrics.js';
import { ARGON, Email, publicUser, USER_COLS, UserPassword, type UserRow } from './account.js';

/**
 * API administrativa (base do painel web da Fase 4).
 *  - admin: gerencia unidades, usuários e dispositivos;
 *  - auditor: somente leitura;
 *  - technician: apenas lista unidades.
 * Toda alteração fica no log de auditoria.
 */

const READERS: readonly Role[] = ['admin', 'auditor'];
const ADMIN: readonly Role[] = ['admin'];

const Uuid = z.uuid();
const IdParam = z.object({ id: Uuid });
const DeviceParam = z.object({ id: z.string().regex(/^[1-9][0-9]{8}$/) });
const UnitName = z.string().trim().min(1).max(80);
const RoleSchema = z.enum(ROLES as [Role, ...Role[]]);
const Limit = (def: number, max: number) => z.object({ limit: z.coerce.number().int().min(1).max(max).default(def) });

const CreateUser = z.object({
  email: Email,
  displayName: z.string().trim().min(1).max(80),
  password: UserPassword,
  role: RoleSchema.default('technician'),
  unitId: Uuid.nullable().default(null),
});
const PatchUser = z
  .object({
    displayName: z.string().trim().min(1).max(80),
    role: RoleSchema,
    active: z.boolean(),
    unitId: Uuid.nullable(),
    password: UserPassword,
  })
  .partial();
const PatchDevice = z.object({ displayName: z.string().trim().max(80), unitId: Uuid.nullable() }).partial();

/** Mesma trava do bootstrap em /auth/register: alterações de papel não correm em paralelo. */
const ROLE_LOCK = 4242001;

function pgCode(e: unknown): string | undefined {
  return typeof e === 'object' && e && 'code' in e ? String((e as { code: unknown }).code) : undefined;
}

export async function adminRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db, audit, hub } = ctx;

  const tx = async <T>(fn: (c: DbClient) => Promise<T>): Promise<T> => {
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT pg_advisory_xact_lock(${ROLE_LOCK})`);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  };

  const unitExists = async (unitId: string | null | undefined) => {
    if (!unitId) return;
    const r = await db.query('SELECT 1 FROM org_units WHERE id=$1', [unitId]);
    if (!r.rowCount) throw new HttpError(400, 'UNIT_NOT_FOUND', 'Unidade não encontrada.');
  };

  /* ------------------------------------------------------------ unidades */

  app.get('/admin/units', async (req) => {
    await requireUser(ctx, req);
    const r = await db.query<{ id: string; name: string; created_at: Date; users: string; devices: string }>(
      `SELECT u.id, u.name, u.created_at,
              (SELECT count(*) FROM users x WHERE x.unit_id=u.id) AS users,
              (SELECT count(*) FROM devices d WHERE d.unit_id=u.id) AS devices
         FROM org_units u ORDER BY lower(u.name)`,
    );
    return {
      units: r.rows.map((u) => ({ id: u.id, name: u.name, createdAt: u.created_at, users: Number(u.users), devices: Number(u.devices) })),
    };
  });

  app.post('/admin/units', async (req, reply) => {
    const me = await requireUser(ctx, req, ADMIN);
    const { name } = z.object({ name: UnitName }).parse(req.body);
    const r = await db
      .query<{ id: string; created_at: Date }>('INSERT INTO org_units (name) VALUES ($1) RETURNING id, created_at', [name])
      .catch((e) => {
        if (pgCode(e) === '23505') throw new HttpError(409, 'UNIT_EXISTS', 'Já existe uma unidade com esse nome.');
        throw e;
      });
    const u = r.rows[0]!;
    await audit.write({ event: 'unit_created', actorUser: me.id, ip: req.ip, detail: { unitId: u.id, name } });
    reply.code(201);
    return { unit: { id: u.id, name, createdAt: u.created_at } };
  });

  app.patch('/admin/units/:id', async (req) => {
    const me = await requireUser(ctx, req, ADMIN);
    const { id } = IdParam.parse(req.params);
    const { name } = z.object({ name: UnitName }).parse(req.body);
    const r = await db.query('UPDATE org_units SET name=$2 WHERE id=$1', [id, name]).catch((e) => {
      if (pgCode(e) === '23505') throw new HttpError(409, 'UNIT_EXISTS', 'Já existe uma unidade com esse nome.');
      throw e;
    });
    if (!r.rowCount) throw new HttpError(404, 'NOT_FOUND', 'Unidade não encontrada.');
    await audit.write({ event: 'unit_renamed', actorUser: me.id, ip: req.ip, detail: { unitId: id, name } });
    return { ok: true };
  });

  app.delete('/admin/units/:id', async (req) => {
    const me = await requireUser(ctx, req, ADMIN);
    const { id } = IdParam.parse(req.params);
    // Usuários e dispositivos da unidade ficam "sem unidade" (ON DELETE SET NULL).
    const r = await db.query('DELETE FROM org_units WHERE id=$1', [id]);
    if (!r.rowCount) throw new HttpError(404, 'NOT_FOUND', 'Unidade não encontrada.');
    await audit.write({ event: 'unit_deleted', actorUser: me.id, ip: req.ip, detail: { unitId: id } });
    return { ok: true };
  });

  /* ------------------------------------------------------------ usuários */

  app.get('/admin/users', async (req) => {
    await requireUser(ctx, req, READERS);
    const r = await db.query<UserRow>(`SELECT ${USER_COLS} FROM users ORDER BY created_at, id`);
    return { users: r.rows.map(publicUser) };
  });

  app.post('/admin/users', async (req, reply) => {
    const me = await requireUser(ctx, req, ADMIN);
    const body = CreateUser.parse(req.body);
    await unitExists(body.unitId);
    const passwordHash = await hash(body.password, ARGON);
    const r = await db.query<UserRow>(
      `INSERT INTO users (email, password_hash, display_name, role, unit_id) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT DO NOTHING RETURNING ${USER_COLS}`,
      [body.email, passwordHash, body.displayName, body.role, body.unitId],
    );
    const u = r.rows[0];
    if (!u) throw new HttpError(409, 'EMAIL_TAKEN', 'E-mail já cadastrado.');
    await audit.write({ event: 'user_created', actorUser: me.id, ip: req.ip, detail: { userId: u.id, role: u.role, unitId: u.unit_id } });
    reply.code(201);
    return { user: publicUser(u) };
  });

  app.patch('/admin/users/:id', async (req) => {
    const me = await requireUser(ctx, req, ADMIN);
    const { id } = IdParam.parse(req.params);
    const body = PatchUser.parse(req.body ?? {});
    await unitExists(body.unitId);
    const passwordHash = body.password ? await hash(body.password, ARGON) : null;
    const user = await tx(async (c) => {
      const cur = await c.query<UserRow>(`SELECT ${USER_COLS} FROM users WHERE id=$1 FOR UPDATE`, [id]);
      const u = cur.rows[0];
      if (!u) throw new HttpError(404, 'NOT_FOUND', 'Usuário não encontrado.');
      const losesAdmin = u.role === 'admin' && u.active && ((body.role && body.role !== 'admin') || body.active === false);
      if (losesAdmin) {
        const others = await c.query("SELECT 1 FROM users WHERE role='admin' AND active AND id<>$1 LIMIT 1", [id]);
        if (!others.rowCount) throw new HttpError(409, 'LAST_ADMIN', 'É preciso manter ao menos um administrador ativo.');
      }
      const r = await c.query<UserRow>(
        `UPDATE users SET display_name=COALESCE($2,display_name), role=COALESCE($3,role), active=COALESCE($4,active),
                unit_id=CASE WHEN $5::boolean THEN $6::uuid ELSE unit_id END,
                password_hash=COALESCE($7,password_hash)
          WHERE id=$1 RETURNING ${USER_COLS}`,
        [id, body.displayName ?? null, body.role ?? null, body.active ?? null, body.unitId !== undefined, body.unitId ?? null, passwordHash],
      );
      return r.rows[0]!;
    });
    const changed = Object.keys(body).filter((k) => k !== 'password');
    await audit.write({
      event: 'user_updated',
      actorUser: me.id,
      ip: req.ip,
      detail: { userId: id, changed, passwordReset: !!passwordHash, role: user.role, active: user.active, unitId: user.unit_id },
    });
    return { user: publicUser(user) };
  });

  /* -------------------------------------------------------- dispositivos */

  app.get('/admin/devices', async (req) => {
    await requireUser(ctx, req, READERS);
    const r = await db.query<{
      id: string;
      name: string;
      display_name: string;
      os: string;
      os_user: string;
      app_version: string;
      fingerprint: string;
      unit_id: string | null;
      user_id: string | null;
      last_ip: string | null;
      last_seen_at: Date | null;
      created_at: Date;
    }>(
      `SELECT id, name, display_name, os, os_user, app_version, fingerprint, unit_id, user_id, last_ip, last_seen_at, created_at
         FROM devices ORDER BY last_seen_at DESC NULLS LAST, created_at DESC`,
    );
    return {
      devices: r.rows.map((d) => ({
        deviceId: d.id,
        name: d.name,
        displayName: d.display_name,
        os: d.os,
        osUser: d.os_user,
        appVersion: d.app_version,
        fingerprint: d.fingerprint,
        unitId: d.unit_id,
        userId: d.user_id,
        lastIp: d.last_ip,
        online: hub.isOnline(d.id),
        lastSeenAt: d.last_seen_at,
        createdAt: d.created_at,
      })),
    };
  });

  app.patch('/admin/devices/:id', async (req) => {
    const me = await requireUser(ctx, req, ADMIN);
    const { id } = DeviceParam.parse(req.params);
    const body = PatchDevice.parse(req.body ?? {});
    await unitExists(body.unitId);
    const r = await db.query(
      `UPDATE devices SET display_name=COALESCE($2,display_name),
              unit_id=CASE WHEN $3::boolean THEN $4::uuid ELSE unit_id END WHERE id=$1`,
      [id, body.displayName ?? null, body.unitId !== undefined, body.unitId ?? null],
    );
    if (!r.rowCount) throw new HttpError(404, 'NOT_FOUND', 'Dispositivo não encontrado.');
    await audit.write({ event: 'device_updated', actorUser: me.id, subjectDevice: id, ip: req.ip, detail: body });
    return { ok: true };
  });

  /* ------------------------------------------------- sessões e auditoria */

  app.get('/admin/sessions', async (req) => {
    await requireUser(ctx, req, READERS);
    const { limit } = Limit(100, 500).parse(req.query);
    const r = await db.query(
      `SELECT id, viewer_id, host_id, viewer_name, host_name, mode, status, created_at, accepted_at, ended_at, duration_sec, end_reason, ${METRIC_COLS}
         FROM sessions ORDER BY created_at DESC LIMIT $1`,
      [limit],
    );
    return {
      sessions: r.rows.map((s) => ({
        id: s.id,
        viewerId: s.viewer_id,
        hostId: s.host_id,
        viewerName: s.viewer_name,
        hostName: s.host_name,
        mode: s.mode,
        status: s.status,
        createdAt: s.created_at,
        acceptedAt: s.accepted_at,
        endedAt: s.ended_at,
        durationSec: s.duration_sec,
        endReason: s.end_reason,
        metrics: publicMetrics(s),
      })),
    };
  });

  app.get('/admin/audit', async (req) => {
    await requireUser(ctx, req, READERS);
    const { limit } = Limit(200, 1000).parse(req.query);
    const r = await db.query(
      `SELECT id, at, event, actor_device, actor_user, subject_device, session_id, ip, detail
         FROM audit_log ORDER BY at DESC, id DESC LIMIT $1`,
      [limit],
    );
    return {
      events: r.rows.map((e) => ({
        id: Number(e.id),
        at: e.at,
        event: e.event,
        actorDevice: e.actor_device,
        actorUser: e.actor_user,
        subjectDevice: e.subject_device,
        sessionId: e.session_id,
        ip: e.ip,
        detail: e.detail,
      })),
    };
  });
}
