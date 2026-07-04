import type { DatabaseSync } from 'node:sqlite';
import type { Param, RunResult, Store } from './store.js';

/** Async-shaped Store over the synchronous built-in node:sqlite driver. */
export function sqliteStore(db: DatabaseSync): Store {
  const norm = (params: Param[]) => params.map((p) => (p === undefined ? null : p));
  let txDepth = 0;
  return {
    dialect: 'sqlite',
    async all<T>(sql: string, ...params: Param[]): Promise<T[]> {
      return db.prepare(sql).all(...(norm(params) as (string | number | null)[])) as T[];
    },
    async get<T>(sql: string, ...params: Param[]): Promise<T | undefined> {
      return db.prepare(sql).get(...(norm(params) as (string | number | null)[])) as T | undefined;
    },
    async run(sql: string, ...params: Param[]): Promise<RunResult> {
      const r = db.prepare(sql).run(...(norm(params) as (string | number | null)[]));
      return { lastId: Number(r.lastInsertRowid) };
    },
    async exec(sql: string): Promise<void> {
      db.exec(sql);
    },
    async tx(fn: () => Promise<void>): Promise<void> {
      if (txDepth > 0) {
        // re-entrant: nested tx joins the outer transaction
        await fn();
        return;
      }
      txDepth++;
      db.exec('BEGIN');
      try {
        await fn();
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      } finally {
        txDepth--;
      }
    },
    async upsert(table, keys, values): Promise<void> {
      const cols = [...Object.keys(keys), ...Object.keys(values)];
      const params = [...Object.values(keys), ...Object.values(values)];
      const updates = Object.keys(values).map((c) => `${c} = excluded.${c}`).join(', ');
      db.prepare(
        `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
         ON CONFLICT(${Object.keys(keys).join(', ')}) DO UPDATE SET ${updates}`,
      ).run(...(norm(params) as (string | number | null)[]));
    },
    async insertIfAbsent(table, keys, values): Promise<void> {
      const cols = [...Object.keys(keys), ...Object.keys(values)];
      const params = [...Object.values(keys), ...Object.values(values)];
      db.prepare(
        `INSERT OR IGNORE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
      ).run(...(norm(params) as (string | number | null)[]));
    },
    async close(): Promise<void> {
      db.close();
    },
  };
}
