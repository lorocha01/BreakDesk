import type { Db } from './db.js';
import { migrate } from './migrate.js';

/** Na ordem das chaves estrangeiras. */
const TABLES = ['org_units', 'users', 'devices', 'sessions', 'audit_log'] as const;
const BATCH = 200;

/**
 * Muda o servidor de lugar: troca o conteúdo de `to` pelo de `from` (IDs, contas, histórico e
 * auditoria), numa transação só. Os valores passam como texto, para servir entre versões
 * diferentes do PostgreSQL.
 */
export async function moveData(from: Db, to: Db): Promise<Record<string, number>> {
  await migrate(from); // o servidor de origem pode ser de uma versão anterior
  await migrate(to);
  const copied: Record<string, number> = {};
  const client = await to.connect();
  try {
    await client.query('BEGIN');
    await client.query(`TRUNCATE ${TABLES.join(', ')}`);
    for (const table of TABLES) {
      const cols = (
        await client.query<{ name: string; type: string }>(
          `SELECT attname AS name, format_type(atttypid, atttypmod) AS type FROM pg_attribute
            WHERE attrelid = '${table}'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
        )
      ).rows;
      const names = cols.map((c) => `"${c.name}"`).join(', ');
      const { rows } = await from.query<Record<string, string | null>>(
        `SELECT ${cols.map((c) => `"${c.name}"::text AS "${c.name}"`).join(', ')} FROM ${table}`,
      );
      for (let i = 0; i < rows.length; i += BATCH) {
        const part = rows.slice(i, i + BATCH);
        const values = part.map((_, r) => `(${cols.map((c, k) => `$${r * cols.length + k + 1}::text::${c.type}`).join(', ')})`);
        await client.query(
          `INSERT INTO ${table} (${names}) VALUES ${values.join(', ')}`,
          part.flatMap((row) => cols.map((c) => row[c.name])),
        );
      }
      copied[table] = rows.length;
    }
    await client.query(
      `SELECT setval(pg_get_serial_sequence('audit_log', 'id'), (SELECT coalesce(max(id), 0) + 1 FROM audit_log), false)`,
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  return copied;
}
