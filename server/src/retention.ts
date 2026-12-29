import type { FastifyBaseLogger } from 'fastify';
import type { Db } from './db.js';

const DAY = 24 * 3600_000;

/** Apaga histórico e auditoria (que têm IPs e nomes de computadores) mais velhos que `days`. */
export async function purgeOld(db: Db, days: number): Promise<number> {
  let n = 0;
  for (const sql of [
    `DELETE FROM audit_log WHERE at < now() - $1::int * interval '1 day'`,
    `DELETE FROM sessions WHERE ended_at < now() - $1::int * interval '1 day'`,
  ]) {
    n += (await db.query(sql, [days])).rowCount ?? 0;
  }
  return n;
}

export function startRetention(db: Db, days: number, log: FastifyBaseLogger): () => void {
  if (days <= 0) return () => {};
  const run = () => purgeOld(db, days).catch((err) => log.error({ err }, 'falha ao apagar registros antigos'));
  void run();
  const timer = setInterval(run, DAY);
  timer.unref();
  return () => clearInterval(timer);
}
