const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

function normalizeParam(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  return value;
}

function translatePgPlaceholders(sql, params = []) {
  if (!params || params.length === 0) {
    return { sql, params: [] };
  }
  const bound = [];
  let out = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) {
      out += ch;
      if (inSingle && sql[i + 1] === "'") {
        out += sql[i + 1];
        i++;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
      continue;
    }
    if (!inSingle && !inDouble && ch === '$') {
      let j = i + 1;
      while (j < sql.length && sql[j] >= '0' && sql[j] <= '9') j++;
      if (j > i + 1) {
        const index = Number(sql.slice(i + 1, j)) - 1;
        if (index < 0 || index >= params.length) {
          throw new Error(`Missing SQL parameter $${index + 1}`);
        }
        bound.push(normalizeParam(params[index]));
        out += '?';
        i = j - 1;
        continue;
      }
    }
    out += ch;
  }

  return { sql: out, params: bound };
}

function normalizeRowKeys(row) {
  if (!row || typeof row !== 'object') return row;
  const normalized = {};
  for (const [key, value] of Object.entries(row)) {
    normalized[key.toLowerCase()] = value;
  }
  return normalized;
}

function returnsRows(sql) {
  const trimmed = String(sql || '')
    .replace(/^\s*(?:--[^\n]*\n\s*)*/, '')
    .trim();
  if (/^(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(trimmed)) return true;
  if (/\bRETURNING\b/i.test(trimmed)) return true;
  return false;
}

function configureSqlitePragmas(db, filePath) {
  if (filePath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = FULL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
}

function registerSqliteHelpers(db) {
  db.function('digits_only', { deterministic: true }, (value) => {
    if (value === null || value === undefined) return null;
    const digits = String(value).replace(/\D/g, '');
    return digits.length ? digits : null;
  });
  db.function('is_valid_phone_digits', { deterministic: true }, (value) => {
    if (value === null || value === undefined) return 0;
    return /^[0-9]{7,}$/.test(String(value)) ? 1 : 0;
  });
  db.function('is_jid_like_name', { deterministic: true }, (value) => {
    if (value === null || value === undefined) return 0;
    return /@(?:c\.us|s\.whatsapp\.net|g\.us|broadcast|newsletter)$/i.test(String(value).trim()) ? 1 : 0;
  });
}

function openSqliteDatabase(filePath) {
  if (filePath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  }
  const db = new DatabaseSync(filePath);
  configureSqlitePragmas(db, filePath);
  registerSqliteHelpers(db);
  return db;
}

function createSqlitePool(filePath) {
  let rawDb = null;
  let txDepth = 0;

  function getSqliteDb() {
    if (!rawDb) {
      rawDb = openSqliteDatabase(filePath);
    }
    return rawDb;
  }

  function querySync(sql, params = []) {
    const db = getSqliteDb();
    const translated = translatePgPlaceholders(sql, params);
    const stmt = db.prepare(translated.sql);
    if (returnsRows(translated.sql)) {
      const rawRows = stmt.all(...translated.params);
      const rows = rawRows.map(normalizeRowKeys);
      return { rows, rowCount: rows.length };
    }
    const info = stmt.run(...translated.params);
    return {
      rows: [],
      rowCount: Number(info.changes || 0),
      lastInsertRowid: info.lastInsertRowid !== undefined ? Number(info.lastInsertRowid) : null
    };
  }

  async function query(sql, params = []) {
    return querySync(sql, params);
  }

  function execSync(sql) {
    return getSqliteDb().exec(sql);
  }

  function transactionSync(fn) {
    const db = getSqliteDb();
    const isOuter = txDepth === 0;
    const savepoint = isOuter ? null : `sp_${txDepth}`;
    txDepth++;
    try {
      if (isOuter) {
        db.exec('BEGIN IMMEDIATE');
      } else {
        db.exec(`SAVEPOINT ${savepoint}`);
      }
      const result = fn(adapter);
      if (isOuter) {
        db.exec('COMMIT');
      } else {
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
      return result;
    } catch (err) {
      try {
        if (isOuter) {
          db.exec('ROLLBACK');
        } else {
          db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        }
      } catch (_) {
        // ignore rollback cleanup failure if already rolled back
      }
      throw err;
    } finally {
      txDepth--;
    }
  }

  async function withTransaction(fn) {
    const db = getSqliteDb();
    const isOuter = txDepth === 0;
    const savepoint = isOuter ? null : `sp_${txDepth}`;
    txDepth++;
    try {
      if (isOuter) {
        db.exec('BEGIN IMMEDIATE');
      } else {
        db.exec(`SAVEPOINT ${savepoint}`);
      }
      const result = await fn(adapter);
      if (isOuter) {
        db.exec('COMMIT');
      } else {
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
      return result;
    } catch (err) {
      try {
        if (isOuter) {
          db.exec('ROLLBACK');
        } else {
          db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        }
      } catch (_) {
        // ignore rollback cleanup failure
      }
      throw err;
    } finally {
      txDepth--;
    }
  }

  async function connect() {
    return {
      query,
      release() {}
    };
  }

  async function end() {
    if (rawDb) {
      rawDb.close();
      rawDb = null;
    }
  }

  function closeSync() {
    if (rawDb) {
      rawDb.close();
      rawDb = null;
    }
  }

  const adapter = {
    driver: 'sqlite',
    filePath,
    query,
    _nativeQuery: query,
    querySync,
    execSync,
    transactionSync,
    withTransaction,
    connect,
    end,
    closeSync,
    getSqliteDb,
    on() {}
  };

  return adapter;
}

function createPostgresPool(connectionString) {
  const { Pool } = require('pg');
  const pgPool = new Pool({ connectionString });
  pgPool.on('error', (err) => {
    console.error('Unexpected database error', err);
  });
  pgPool.driver = 'postgres';
  pgPool.withTransaction = async (fn) => {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  };
  return pgPool;
}

const pool = config.dbDriver === 'postgres'
  ? createPostgresPool(config.databaseUrl)
  : createSqlitePool(config.sqlitePath);

async function testConnection(targetPool = pool) {
  await targetPool.query('SELECT 1');
}

async function waitForDb(retries = 5, delayMs = 2000, targetPool = pool) {
  const label = targetPool.driver === 'postgres' ? 'PostgreSQL' : 'SQLite';
  for (let i = 0; i < retries; i++) {
    try {
      await testConnection(targetPool);
      console.log(`Connected to ${label}`);
      return;
    } catch (err) {
      console.error(`${label} connection error:`, err.message);
      if (i === retries - 1) throw err;
      console.log('Retrying database connection in', delayMs, 'ms');
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
}

module.exports = {
  pool,
  driver: pool.driver,
  sqlitePath: config.sqlitePath,
  testConnection,
  waitForDb,
  createSqlitePool,
  createPostgresPool,
  translatePgPlaceholders
};
