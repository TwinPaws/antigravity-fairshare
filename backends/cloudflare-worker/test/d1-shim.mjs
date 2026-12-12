import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.resolve(__dirname, '..', 'schema.sql');

function toPlainObject(row) {
  if (row === null || row === undefined) return null;
  return Object.assign({}, row);
}

function normalizeParam(p) {
  if (p === undefined) {
    throw new TypeError('D1 shim: undefined parameter passed to bind(); use null instead');
  }
  return p;
}

class D1PreparedStatementShim {
  constructor(db, sql, params = []) {
    this._db = db;
    this._sql = sql;
    this._params = params;
  }

  bind(...params) {
    return new D1PreparedStatementShim(
      this._db,
      this._sql,
      params.map(normalizeParam),
    );
  }

  async first(colName) {
    const stmt = this._db.prepare(this._sql);
    const row = stmt.get(...this._params);
    if (!row) return null;
    const plain = toPlainObject(row);
    if (colName !== undefined) {
      return plain[colName] ?? null;
    }
    return plain;
  }

  async all() {
    const stmt = this._db.prepare(this._sql);
    const rows = stmt.all(...this._params).map(toPlainObject);
    return {
      results: rows,
      success: true,
      meta: {},
    };
  }

  async run() {
    const stmt = this._db.prepare(this._sql);
    const info = stmt.run(...this._params);
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info.changes || 0),
        last_row_id: Number(info.lastInsertRowid || 0),
      },
    };
  }
}

export class D1DatabaseShim {
  constructor(initialSql = null) {
    this._db = new DatabaseSync(':memory:');
    const schemaSql = initialSql !== null ? initialSql : fs.readFileSync(SCHEMA_PATH, 'utf8');
    this._db.exec(schemaSql);
  }

  prepare(sql) {
    return new D1PreparedStatementShim(this._db, sql);
  }

  async exec(sql) {
    this._db.exec(sql);
    return { count: 1, duration: 0 };
  }

  async batch(statements) {
    const results = [];
    this._db.exec('BEGIN IMMEDIATE');
    try {
      for (const s of statements) {
        const stmt = this._db.prepare(s._sql);
        const trimmed = s._sql.trim().toUpperCase();
        if (trimmed.startsWith('SELECT') || trimmed.startsWith('WITH') || trimmed.startsWith('PRAGMA')) {
          const rows = stmt.all(...s._params).map(toPlainObject);
          results.push({ results: rows, success: true, meta: {} });
        } else {
          const info = stmt.run(...s._params);
          results.push({
            results: [],
            success: true,
            meta: {
              changes: Number(info.changes || 0),
              last_row_id: Number(info.lastInsertRowid || 0),
            },
          });
        }
      }
      this._db.exec('COMMIT');
      return results;
    } catch (err) {
      this._db.exec('ROLLBACK');
      throw err;
    }
  }

  close() {
    this._db.close();
  }
}

export function createTestEnv(overrides = {}) {
  const db = overrides.DB || new D1DatabaseShim();
  const env = {
    DB: db,
    FAMILY_VIEWER_TOKEN: 'test-viewer-secret-token-2026',
    FAMILY_ADMIN_TOKEN: 'test-admin-secret-token-2026',
    GROUP_TIMEZONE: 'Asia/Shanghai',
    DEFAULT_POOL_MODE: 'shared',
    ASSETS: {
      async fetch(req) {
        const url = new URL(req.url);
        return new Response(`<html>SPA:${url.pathname}</html>`, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      },
    },
    ...overrides,
  };
  return env;
}
