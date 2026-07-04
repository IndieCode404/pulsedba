import { describe, expect, it } from 'vitest';
import { translateSql } from './store.js';
import { openMemoryStore } from './index.js';

describe('T-SQL dialect translator', () => {
  it('converts positional params to named params', () => {
    expect(translateSql('SELECT * FROM t WHERE a = ? AND b = ?')).toBe(
      'SELECT * FROM t WHERE a = @p0 AND b = @p1',
    );
  });

  it('ignores question marks inside string literals', () => {
    expect(translateSql(`SELECT * FROM t WHERE a = '?' AND b = ?`)).toBe(
      `SELECT * FROM t WHERE a = '?' AND b = @p0`,
    );
  });

  it('rewrites LIMIT to OFFSET/FETCH', () => {
    expect(translateSql('SELECT * FROM t ORDER BY x DESC LIMIT 20')).toBe(
      'SELECT * FROM t ORDER BY x DESC OFFSET 0 ROWS FETCH NEXT 20 ROWS ONLY',
    );
    expect(translateSql('SELECT * FROM t WHERE a = ? ORDER BY x LIMIT 5')).toBe(
      'SELECT * FROM t WHERE a = @p0 ORDER BY x OFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY',
    );
  });

  it('leaves plain SQL untouched', () => {
    expect(translateSql('SELECT COUNT(*) AS n FROM datasources')).toBe(
      'SELECT COUNT(*) AS n FROM datasources',
    );
  });
});

describe('sqlite store adapter', () => {
  it('run/get/all/upsert/insertIfAbsent round-trip', async () => {
    const s = openMemoryStore();
    await s.run(`INSERT INTO settings ([key], value) VALUES (?, ?)`, 'a', '1');
    expect((await s.get<{ value: string }>('SELECT value FROM settings WHERE [key] = ?', 'a'))?.value).toBe('1');
    await s.upsert('settings', { '[key]': 'a' }, { value: '2' });
    expect((await s.get<{ value: string }>('SELECT value FROM settings WHERE [key] = ?', 'a'))?.value).toBe('2');
    await s.insertIfAbsent('settings', { '[key]': 'a' }, { value: '3' });
    expect((await s.get<{ value: string }>('SELECT value FROM settings WHERE [key] = ?', 'a'))?.value).toBe('2');
    expect(await s.all('SELECT * FROM settings')).toHaveLength(1);
  });

  it('transactions roll back on error and support nesting', async () => {
    const s = openMemoryStore();
    await expect(
      s.tx(async () => {
        await s.run(`INSERT INTO settings ([key], value) VALUES ('x', '1')`);
        await s.tx(async () => {
          await s.run(`INSERT INTO settings ([key], value) VALUES ('y', '2')`);
        });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await s.all('SELECT * FROM settings')).toHaveLength(0);
  });
});
