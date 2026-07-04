/**
 * Pluggable storage layer. Two backends:
 *  - sqlite (default): Node's built-in node:sqlite — zero setup.
 *  - mssql: the user's own SQL Server as the primary repository
 *    (PULSEDBA_STORE=mssql). Still local-first — it's YOUR server.
 *
 * All application SQL is written in the SQLite dialect subset below and
 * translated for T-SQL by `translateSql` (we control every query in the app):
 *  - `?` positional params            → `@p0..@pN`
 *  - `LIMIT n` (with ORDER BY)        → `OFFSET 0 ROWS FETCH NEXT n ROWS ONLY`
 *  - `INSERT OR IGNORE INTO t ...`    → `IF NOT EXISTS` guard (via upsert helper)
 *  - `ON CONFLICT(...) DO UPDATE`     → handled by the `upsert` helper instead
 */
export type Param = string | number | null | undefined;

export interface RunResult {
  lastId?: number;
}

export interface Store {
  dialect: 'sqlite' | 'mssql';
  all<T = Record<string, unknown>>(sql: string, ...params: Param[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: string, ...params: Param[]): Promise<T | undefined>;
  run(sql: string, ...params: Param[]): Promise<RunResult>;
  exec(sql: string): Promise<void>;
  /** Best-effort transaction (batch on mssql, BEGIN/COMMIT on sqlite). */
  tx(fn: () => Promise<void>): Promise<void>;
  /** Insert-or-update by key columns — dialect-appropriate implementation. */
  upsert(table: string, keys: Record<string, Param>, values: Record<string, Param>): Promise<void>;
  /** Insert only when the key combination does not exist yet. */
  insertIfAbsent(table: string, keys: Record<string, Param>, values: Record<string, Param>): Promise<void>;
  close(): Promise<void>;
}

/** Translate our SQLite-dialect SQL subset to T-SQL. Pure function (unit-tested). */
export function translateSql(sql: string): string {
  let out = sql;

  // positional params: ? → @p0, @p1, ... (ignore ? inside string literals)
  let idx = 0;
  let inString = false;
  let res = '';
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (ch === "'") inString = !inString;
    if (ch === '?' && !inString) {
      res += `@p${idx++}`;
    } else {
      res += ch;
    }
  }
  out = res;

  // LIMIT n → OFFSET/FETCH (requires ORDER BY; all our LIMIT queries order)
  out = out.replace(/\bLIMIT\s+(\d+|@p\d+)\b/gi, 'OFFSET 0 ROWS FETCH NEXT $1 ROWS ONLY');

  return out;
}

/** Ensure a query that uses OFFSET/FETCH has an ORDER BY; used defensively. */
export function hasOrderBy(sql: string): boolean {
  return /\border\s+by\b/i.test(sql);
}
