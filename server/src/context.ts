import type { FastifyRequest } from 'fastify';
import type { Audit } from './audit.js';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { HttpError } from './errors.js';
import type { SignalingHub } from './signaling.js';
import type { Tokens, TokenType } from './tokens.js';

export interface AppContext {
  cfg: Config;
  db: Db;
  tokens: Tokens;
  audit: Audit;
  hub: SignalingHub;
}

export function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) return null;
  return h.slice(7).trim() || null;
}

export async function requireAuth(ctx: AppContext, req: FastifyRequest, typ: TokenType): Promise<string> {
  const t = bearer(req);
  const sub = t ? await ctx.tokens.verify(t, typ) : null;
  if (!sub) throw new HttpError(401, 'UNAUTHORIZED', typ === 'device' ? 'Token de dispositivo inválido.' : 'Token de usuário inválido.');
  return sub;
}

export type Role = 'admin' | 'technician' | 'auditor';
export const ROLES: readonly Role[] = ['admin', 'technician', 'auditor'];

export interface AuthUser {
  id: string;
  role: Role;
  unitId: string | null;
}

/**
 * Autentica um usuário e confere o estado atual no banco a cada requisição: contas desativadas
 * ou com papel alterado perdem o acesso na hora, sem esperar o token expirar.
 */
export async function requireUser(ctx: AppContext, req: FastifyRequest, roles?: readonly Role[]): Promise<AuthUser> {
  const id = await requireAuth(ctx, req, 'user');
  const r = await ctx.db.query<{ role: Role; active: boolean; unit_id: string | null }>(
    'SELECT role, active, unit_id FROM users WHERE id=$1',
    [id],
  );
  const u = r.rows[0];
  if (!u) throw new HttpError(401, 'UNAUTHORIZED', 'Usuário não existe mais.');
  if (!u.active) throw new HttpError(403, 'ACCOUNT_DISABLED', 'Conta desativada pelo administrador.');
  if (roles && !roles.includes(u.role)) throw new HttpError(403, 'FORBIDDEN', 'Seu perfil não tem permissão para esta ação.');
  return { id, role: u.role, unitId: u.unit_id };
}
