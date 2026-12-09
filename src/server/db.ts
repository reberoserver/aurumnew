/**
 * AURUM — Asynchronous Database Architecture Layer
 *
 * Implements:
 * - Production-First Async MySQL 8 Architecture (InnoDB, utf8mb4, ACID transactions, row-level locking)
 * - Pure async IDatabaseClient interface (`queryOne`, `queryAll`, `execute`, `transaction`, `ping`, `close`)
 * - Zero static `node:sqlite` imports so Node.js 20.x cPanel environments run cleanly
 * - Dev-only dynamic SQLite adapter loaded strictly when NODE_ENV !== 'production' and DATABASE_DRIVER !== 'mysql'
 * - Password hashing (Argon2id) & transparent legacy migration helper
 * - Log credential sanitization & async financial invariant verification
 */

import mysql, { Pool, PoolConnection } from 'mysql2/promise';
import { argon2id, argon2Verify } from 'hash-wasm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { validateRuntimeConfig } from './runtimeConfig.ts';

export type DatabaseEngine = 'mysql' | 'sqlite';

export interface ExecuteResult {
  changes: number;
  lastInsertRowid?: number | bigint;
}

export interface IDatabaseExecutor {
  queryOne<T = any>(sql: string, params?: any[]): Promise<T | null>;
  queryAll<T = any>(sql: string, params?: any[]): Promise<T[]>;
  execute(sql: string, params?: any[]): Promise<ExecuteResult>;
}

export interface IDatabaseClient extends IDatabaseExecutor {
  readonly engine: DatabaseEngine;
  exec(sql: string): Promise<void>;
  transaction<T>(callback: (trx: IDatabaseExecutor) => Promise<T>): Promise<T>;
  ping(): Promise<{ healthy: boolean; latencyMs: number }>;
  close(): Promise<void>;
}

// ----------------------------------------------------------------------------
// DATE & SQL COMPATIBILITY HELPERS
// ----------------------------------------------------------------------------

/**
 * Formats a Date into UTC 'YYYY-MM-DD HH:MM:SS' accepted natively by both
 * MySQL 8 DATETIME/TIMESTAMP (strict mode) and SQLite DATETIME.
 */
export function toSqlDateTime(date: Date = new Date()): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

export function translateSqlToMysql(sql: string): string {
  let s = sql;

  // 1. INSERT OR IGNORE -> INSERT IGNORE
  s = s.replace(/INSERT\s+OR\s+IGNORE\s+INTO/gi, 'INSERT IGNORE INTO');

  // 2. INSERT OR REPLACE -> REPLACE INTO
  s = s.replace(/INSERT\s+OR\s+REPLACE\s+INTO/gi, 'REPLACE INTO');

  // 3. datetime('now', '+X minutes/hours/days') -> DATE_ADD(NOW(), INTERVAL X ...)
  s = s.replace(/datetime\(\s*'now'\s*,\s*'\+(\d+)\s+minutes?'\s*\)/gi, 'DATE_ADD(UTC_TIMESTAMP(), INTERVAL $1 MINUTE)');
  s = s.replace(/datetime\(\s*'now'\s*,\s*'\+(\d+)\s+hours?'\s*\)/gi, 'DATE_ADD(UTC_TIMESTAMP(), INTERVAL $1 HOUR)');
  s = s.replace(/datetime\(\s*'now'\s*,\s*'\+(\d+)\s+days?'\s*\)/gi, 'DATE_ADD(UTC_TIMESTAMP(), INTERVAL $1 DAY)');

  // 4. datetime('now', '-X minutes/hours/days') -> DATE_SUB(NOW(), INTERVAL X ...)
  s = s.replace(/datetime\(\s*'now'\s*,\s*'-(\d+)\s+minutes?'\s*\)/gi, 'DATE_SUB(UTC_TIMESTAMP(), INTERVAL $1 MINUTE)');
  s = s.replace(/datetime\(\s*'now'\s*,\s*'-(\d+)\s+hours?'\s*\)/gi, 'DATE_SUB(UTC_TIMESTAMP(), INTERVAL $1 HOUR)');
  s = s.replace(/datetime\(\s*'now'\s*,\s*'-(\d+)\s+days?'\s*\)/gi, 'DATE_SUB(UTC_TIMESTAMP(), INTERVAL $1 DAY)');

  // 5. Bare datetime('now') -> UTC_TIMESTAMP()
  s = s.replace(/datetime\(\s*'now'\s*\)/gi, 'UTC_TIMESTAMP()');

  return s;
}

function sanitizeParams(params: any[] = []): any[] {
  return params.map((p) => (p === undefined ? null : p));
}

// ----------------------------------------------------------------------------
// ASYNC MYSQL 8 ADAPTER
// ----------------------------------------------------------------------------

class MysqlTransactionExecutor implements IDatabaseExecutor {
  private conn: PoolConnection;

  constructor(conn: PoolConnection) {
    this.conn = conn;
  }

  public async queryOne<T = any>(sql: string, params: any[] = []): Promise<T | null> {
    const converted = translateSqlToMysql(sql);
    const [rows] = await this.conn.execute(converted, sanitizeParams(params));
    return Array.isArray(rows) && rows.length > 0 ? (rows[0] as T) : null;
  }

  public async queryAll<T = any>(sql: string, params: any[] = []): Promise<T[]> {
    const converted = translateSqlToMysql(sql);
    const [rows] = await this.conn.execute(converted, sanitizeParams(params));
    return (Array.isArray(rows) ? rows : []) as T[];
  }

  public async execute(sql: string, params: any[] = []): Promise<ExecuteResult> {
    const converted = translateSqlToMysql(sql);
    const [result] = await this.conn.execute(converted, sanitizeParams(params));
    const header = result as mysql.ResultSetHeader;
    return {
      changes: header?.affectedRows || 0,
      lastInsertRowid: header?.insertId,
    };
  }
}

export class MysqlAdapter implements IDatabaseClient {
  public readonly engine: DatabaseEngine = 'mysql';
  private pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  public getPool(): Pool {
    return this.pool;
  }

  public async queryOne<T = any>(sql: string, params: any[] = []): Promise<T | null> {
    const converted = translateSqlToMysql(sql);
    const [rows] = await this.pool.execute(converted, sanitizeParams(params));
    return Array.isArray(rows) && rows.length > 0 ? (rows[0] as T) : null;
  }

  public async queryAll<T = any>(sql: string, params: any[] = []): Promise<T[]> {
    const converted = translateSqlToMysql(sql);
    const [rows] = await this.pool.execute(converted, sanitizeParams(params));
    return (Array.isArray(rows) ? rows : []) as T[];
  }

  public async execute(sql: string, params: any[] = []): Promise<ExecuteResult> {
    const converted = translateSqlToMysql(sql);
    const [result] = await this.pool.execute(converted, sanitizeParams(params));
    const header = result as mysql.ResultSetHeader;
    return {
      changes: header?.affectedRows || 0,
      lastInsertRowid: header?.insertId,
    };
  }

  public async exec(sql: string): Promise<void> {
    const converted = translateSqlToMysql(sql);
    await this.pool.query(converted);
  }

  public async transaction<T>(callback: (trx: IDatabaseExecutor) => Promise<T>): Promise<T> {
    const conn = await this.pool.getConnection();
    await conn.beginTransaction();
    try {
      const trxExecutor = new MysqlTransactionExecutor(conn);
      const result = await callback(trxExecutor);
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  public async ping(): Promise<{ healthy: boolean; latencyMs: number }> {
    const start = Date.now();
    try {
      await this.pool.query('SELECT 1');
      return { healthy: true, latencyMs: Date.now() - start };
    } catch {
      return { healthy: false, latencyMs: -1 };
    }
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}

// ----------------------------------------------------------------------------
// DEV-ONLY SQLITE ADAPTER (Dynamic import, never statically imported)
// ----------------------------------------------------------------------------

export class SqliteAdapter implements IDatabaseClient {
  public readonly engine: DatabaseEngine = 'sqlite';
  public readonly sqlite: any;
  private txMutex: Promise<void> = Promise.resolve();

  constructor(sqliteInstance: any) {
    this.sqlite = sqliteInstance;
  }

  private normalizeSqlForSqlite(sql: string): string {
    // Strip MySQL-only row-level locking clause for local SQLite dev/test compatibility
    return sql.replace(/\s+FOR\s+UPDATE\b/gi, '');
  }

  public async queryOne<T = any>(sql: string, params: any[] = []): Promise<T | null> {
    const stmt = this.sqlite.prepare(this.normalizeSqlForSqlite(sql));
    const row = stmt.get(...sanitizeParams(params));
    return (row ?? null) as T | null;
  }

  public async queryAll<T = any>(sql: string, params: any[] = []): Promise<T[]> {
    const stmt = this.sqlite.prepare(this.normalizeSqlForSqlite(sql));
    return (stmt.all(...sanitizeParams(params)) || []) as T[];
  }

  public async execute(sql: string, params: any[] = []): Promise<ExecuteResult> {
    const stmt = this.sqlite.prepare(this.normalizeSqlForSqlite(sql));
    const res = stmt.run(...sanitizeParams(params));
    return {
      changes: Number(res?.changes || 0),
      lastInsertRowid: res?.lastInsertRowid,
    };
  }

  public async exec(sql: string): Promise<void> {
    this.sqlite.exec(sql);
  }

  public async transaction<T>(callback: (trx: IDatabaseExecutor) => Promise<T>): Promise<T> {
    let releaseMutex!: () => void;
    const nextLock = new Promise<void>((resolve) => {
      releaseMutex = resolve;
    });
    const prevLock = this.txMutex;
    this.txMutex = prevLock.then(() => nextLock, () => nextLock);
    await prevLock;

    try {
      this.sqlite.exec('BEGIN IMMEDIATE TRANSACTION;');
      try {
        const res = await callback(this);
        this.sqlite.exec('COMMIT;');
        return res;
      } catch (err) {
        try {
          this.sqlite.exec('ROLLBACK;');
        } catch {
          // ignore rollback errors after failed BEGIN/statement
        }
        throw err;
      }
    } finally {
      releaseMutex();
    }
  }

  public async ping(): Promise<{ healthy: boolean; latencyMs: number }> {
    const start = Date.now();
    try {
      this.sqlite.prepare('SELECT 1').get();
      return { healthy: true, latencyMs: Date.now() - start };
    } catch {
      return { healthy: false, latencyMs: -1 };
    }
  }

  public async close(): Promise<void> {
    this.sqlite.close();
  }
}

// ----------------------------------------------------------------------------
// UNINITIALIZED GUARD & GLOBAL DATABASE INSTANCE
// ----------------------------------------------------------------------------

class UninitializedDatabaseClient implements IDatabaseClient {
  public readonly engine: DatabaseEngine = 'mysql';

  private fail(): never {
    throw new Error('[AURUM-DB] Database client accessed before initialization. Ensure MySQL or dev database initialization runs at startup.');
  }

  public async queryOne(): Promise<any> { this.fail(); }
  public async queryAll(): Promise<any[]> { this.fail(); }
  public async execute(): Promise<ExecuteResult> { this.fail(); }
  public async exec(): Promise<void> { this.fail(); }
  public async transaction<T>(): Promise<T> { this.fail(); }
  public async ping(): Promise<{ healthy: boolean; latencyMs: number }> { return { healthy: false, latencyMs: -1 }; }
  public async close(): Promise<void> { /* no-op */ }
}

const ACTIVE_DB_SYMBOL = Symbol.for('aurum.activeDbClient');
const globalStore = globalThis as Record<symbol, IDatabaseClient | undefined>;
if (!globalStore[ACTIVE_DB_SYMBOL]) {
  globalStore[ACTIVE_DB_SYMBOL] = new UninitializedDatabaseClient();
}

export function getDatabaseClient(): IDatabaseClient {
  return globalStore[ACTIVE_DB_SYMBOL]!;
}

export const db: IDatabaseClient = {
  get engine(): DatabaseEngine {
    return getDatabaseClient().engine;
  },
  queryOne<T = any>(sql: string, params?: any[]): Promise<T | null> {
    return getDatabaseClient().queryOne<T>(sql, params);
  },
  queryAll<T = any>(sql: string, params?: any[]): Promise<T[]> {
    return getDatabaseClient().queryAll<T>(sql, params);
  },
  execute(sql: string, params?: any[]): Promise<ExecuteResult> {
    return getDatabaseClient().execute(sql, params);
  },
  exec(sql: string): Promise<void> {
    return getDatabaseClient().exec(sql);
  },
  transaction<T>(callback: (trx: IDatabaseExecutor) => Promise<T>): Promise<T> {
    return getDatabaseClient().transaction<T>(callback);
  },
  ping(): Promise<{ healthy: boolean; latencyMs: number }> {
    return getDatabaseClient().ping();
  },
  close(): Promise<void> {
    return getDatabaseClient().close();
  },
};

export function setDatabaseClient(client: IDatabaseClient) {
  if (client === db) return;
  globalStore[ACTIVE_DB_SYMBOL] = client;
}

export interface ActiveDatabaseIdentity {
  verified: boolean;
  engine: DatabaseEngine;
  databaseName: string;
  detail: string;
  serverHostname: string;
  serverPort: string;
  serverId: string;
  serverVersion: string;
  connectionHost: string;
  serverIdentity: string;
}

export async function getActiveDatabaseIdentity(
  targetDb: IDatabaseClient = db
): Promise<ActiveDatabaseIdentity> {
  if (targetDb.engine === 'mysql') {
    const row = await targetDb.queryOne<any>(
      'SELECT DATABASE() AS db_name, @@hostname AS host_name, @@port AS db_port, @@server_id AS server_id, VERSION() AS server_version'
    );
    const databaseName = row?.db_name ? String(row.db_name).trim() : '';
    const hostName = row?.host_name ? String(row.host_name).trim() : '';
    const port = row?.db_port !== undefined && row?.db_port !== null ? String(row.db_port).trim() : '';
    const serverId = row?.server_id !== undefined && row?.server_id !== null ? String(row.server_id).trim() : '';
    const serverVersion = row?.server_version ? String(row.server_version).trim() : '';
    const connectionHost = String(process.env.MYSQL_HOST || hostName || '').trim();
    const serverIdentity = hostName
      ? `${hostName}:${port || '3306'}${serverId ? `#server_id=${serverId}` : ''}`
      : '';
    return {
      verified: Boolean(databaseName && hostName && port),
      engine: 'mysql',
      databaseName,
      detail: `${databaseName || '(unselected)'}@${hostName || 'unknown'}:${port || 'unknown'}${serverId ? ` (server_id=${serverId})` : ''}`,
      serverHostname: hostName || 'unknown',
      serverPort: port || 'unknown',
      serverId: serverId || 'unknown',
      serverVersion: serverVersion || 'unknown',
      connectionHost: connectionHost || 'unknown',
      serverIdentity: serverIdentity || 'unknown',
    };
  }

  const list = await targetDb.queryAll<any>('PRAGMA database_list');
  const mainEntry = Array.isArray(list)
    ? list.find((entry: any) => entry.name === 'main') || list[0]
    : null;
  if (!mainEntry) {
    return {
      verified: false,
      engine: 'sqlite',
      databaseName: '',
      detail: 'PRAGMA database_list returned no active database',
      serverHostname: os.hostname() || 'localhost',
      serverPort: 'sqlite-embedded',
      serverId: '',
      serverVersion: `sqlite:${process.version}`,
      connectionHost: 'unknown',
      serverIdentity: 'unknown',
    };
  }
  const fallbackFilePath = String((targetDb as any)?.sqlite?.__aurumDbFilePath || '').trim();
  const filePath = mainEntry.file ? String(mainEntry.file).trim() : fallbackFilePath || ':memory:';
  const resolvedPath = filePath === ':memory:' ? ':memory:' : path.resolve(filePath);
  const databaseName =
    filePath === ':memory:'
      ? 'sqlite_memory_staging'
      : path.basename(filePath).replace(/\.db$/i, '') || 'aurum';
  const localHostname = os.hostname() || 'localhost';
  return {
    verified: Boolean(databaseName),
    engine: 'sqlite',
    databaseName,
    detail: resolvedPath,
    serverHostname: localHostname,
    serverPort: 'sqlite-embedded',
    serverId: resolvedPath,
    serverVersion: `sqlite:${process.version}`,
    connectionHost: resolvedPath === ':memory:' ? ':memory:' : path.dirname(resolvedPath),
    serverIdentity: `sqlite://${localHostname}${resolvedPath === ':memory:' ? '/:memory:' : resolvedPath}`,
  };
}

export interface SqliteSyncStatementLike {
  get(...params: any[]): any;
  all(...params: any[]): any[];
  run(...params: any[]): { changes: number; lastInsertRowid?: number | bigint };
}

export interface SqliteSyncHandle {
  exec(sql: string): void;
  prepare(sql: string): SqliteSyncStatementLike;
  close(): void;
  readonly driver?: 'node:sqlite' | 'sql.js';
  readonly __aurumDbFilePath?: string;
}

let cachedSqlJsStaticPromise: Promise<any> | null = null;

async function getSqlJsStatic(): Promise<any> {
  if (!cachedSqlJsStaticPromise) {
    const modName = 'sql.' + 'js';
    const wasmSubpath = `${modName}/dist/sql-wasm.wasm`;
    cachedSqlJsStaticPromise = (async () => {
      const nodeRequire = createRequire(
        typeof __filename !== 'undefined' ? __filename : path.resolve(process.cwd(), 'package.json')
      );
      let mod: any = null;
      let wasmDir: string | null = null;
      try {
        mod = nodeRequire(modName);
        wasmDir = path.dirname(nodeRequire.resolve(wasmSubpath));
      } catch {
        mod = await import(/* @vite-ignore */ modName);
      }
      if (!wasmDir) {
        wasmDir = path.dirname(path.resolve(process.cwd(), 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'));
      }
      const initSqlJs = mod?.default || mod;
      return initSqlJs({
        locateFile: (file: string) => path.join(wasmDir!, file),
      });
    })().catch((err) => {
      cachedSqlJsStaticPromise = null;
      throw err;
    });
  }
  return cachedSqlJsStaticPromise;
}

function normalizeSqlJsParams(params: any[]): any[] {
  return params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'bigint') return Number(p);
    return p;
  });
}

async function createSqlJsSyncHandle(dbPath: string): Promise<SqliteSyncHandle> {
  const SQL = await getSqlJsStatic();
  const isMemory = !dbPath || dbPath === ':memory:';
  const resolvedPath = isMemory ? ':memory:' : path.resolve(dbPath);

  let initialData: Uint8Array | undefined;
  if (!isMemory && fs.existsSync(resolvedPath)) {
    const stat = fs.statSync(resolvedPath);
    if (stat.size > 0) {
      initialData = new Uint8Array(fs.readFileSync(resolvedPath));
    }
  }

  const rawDb = initialData ? new SQL.Database(initialData) : new SQL.Database();
  let closed = false;

  const flushToDisk = () => {
    if (isMemory || closed) return;
    const parentDir = path.dirname(resolvedPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    const bytes = rawDb.export();
    const tmpPath = `${resolvedPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, Buffer.from(bytes));
    fs.renameSync(tmpPath, resolvedPath);
  };

  return {
    driver: 'sql.js',
    __aurumDbFilePath: resolvedPath,
    exec(sql: string): void {
      if (closed) throw new Error('Database handle is already closed.');
      rawDb.exec(sql);
      if (!isMemory && /^\s*COMMIT\s*;?\s*$/i.test(sql)) {
        flushToDisk();
      }
    },
    prepare(sql: string): SqliteSyncStatementLike {
      return {
        get(...params: any[]): any {
          if (closed) throw new Error('Database handle is already closed.');
          const stmt = rawDb.prepare(sql);
          try {
            const bound = normalizeSqlJsParams(params);
            if (bound.length > 0) stmt.bind(bound);
            if (!stmt.step()) return undefined;
            return stmt.getAsObject();
          } finally {
            stmt.free();
          }
        },
        all(...params: any[]): any[] {
          if (closed) throw new Error('Database handle is already closed.');
          const stmt = rawDb.prepare(sql);
          try {
            const bound = normalizeSqlJsParams(params);
            if (bound.length > 0) stmt.bind(bound);
            const rows: any[] = [];
            while (stmt.step()) {
              rows.push(stmt.getAsObject());
            }
            return rows;
          } finally {
            stmt.free();
          }
        },
        run(...params: any[]): { changes: number; lastInsertRowid?: number | bigint } {
          if (closed) throw new Error('Database handle is already closed.');
          const stmt = rawDb.prepare(sql);
          try {
            const bound = normalizeSqlJsParams(params);
            if (bound.length > 0) stmt.bind(bound);
            stmt.step();
          } finally {
            stmt.free();
          }
          const changes = rawDb.getRowsModified();
          let lastInsertRowid: number | undefined;
          const idStmt = rawDb.prepare('SELECT last_insert_rowid() AS id');
          try {
            if (idStmt.step()) {
              const obj = idStmt.getAsObject() as any;
              if (obj && obj.id !== undefined && obj.id !== null) {
                lastInsertRowid = Number(obj.id);
              }
            }
          } finally {
            idStmt.free();
          }
          return { changes, lastInsertRowid };
        },
      };
    },
    close(): void {
      if (closed) return;
      try {
        flushToDisk();
      } finally {
        closed = true;
        rawDb.close();
      }
    },
  };
}

/**
 * Opens an embedded synchronous SQLite database handle using `node:sqlite` on Node >= 22.5
 * or pure-WASM `sql.js` on Node 20.x hosts (never statically imports `node:sqlite`).
 */
export async function openSqliteSyncOrWasm(
  dbPath: string,
  options?: { forceSqlJs?: boolean }
): Promise<SqliteSyncHandle> {
  const preferSqlJs =
    Boolean(options?.forceSqlJs) ||
    String(process.env.AURUM_SQLITE_DRIVER || '').trim().toLowerCase() === 'sqljs';

  if (!preferSqlJs) {
    const sqliteModuleName = 'node:' + 'sqlite';
    try {
      const sqliteMod = await import(/* @vite-ignore */ sqliteModuleName);
      const DatabaseSync = sqliteMod.DatabaseSync;
      const handle = new DatabaseSync(dbPath) as SqliteSyncHandle;
      return handle;
    } catch (err: any) {
      const code = String(err?.code || '');
      const msg = String(err?.message || err || '');
      const isUnsupportedBuiltin =
        code === 'ERR_UNKNOWN_BUILTIN_MODULE' ||
        /No such built-in module|Cannot find module 'node:sqlite'/i.test(msg);
      if (!isUnsupportedBuiltin) {
        throw err;
      }
    }
  }

  try {
    return await createSqlJsSyncHandle(dbPath);
  } catch (err: any) {
    throw new Error(
      `Embedded SQLite could not initialize via node:sqlite or sql.js WASM fallback. Configure DATABASE_DRIVER=mysql or ensure sql.js dependency is installed. (${err?.message || err})`
    );
  }
}

/**
 * Dynamically initializes local SQLite database via computed module specifier or sql.js WASM fallback
 * so Node.js 20.x environments work cleanly without native `node:sqlite`.
 */
export async function initSqliteDevDatabase(customPath?: string): Promise<IDatabaseClient> {
  const cfg = validateRuntimeConfig(process.env);
  if (!cfg.sqlitePermitted) {
    throw new Error(
      `[AURUM-FATAL] SQLite initialization is strictly forbidden in ${cfg.aurumEnv} mode (DATABASE_DRIVER=${cfg.databaseDriver}).`
    );
  }

  const targetPath = customPath || process.env.SQLITE_DEV_DB_PATH;
  let dbPath = targetPath
    ? path.resolve(targetPath)
    : path.join(path.resolve(process.cwd(), 'data'), 'aurum.db');

  try {
    const dbDir = path.dirname(dbPath);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }
  } catch {
    const fallbackDir = '/tmp/aurum-data';
    if (!fs.existsSync(fallbackDir)) {
      fs.mkdirSync(fallbackDir, { recursive: true });
    }
    dbPath = path.join(fallbackDir, 'aurum.db');
  }

  const rawSqlite = await openSqliteSyncOrWasm(dbPath);
  rawSqlite.exec('PRAGMA journal_mode = WAL;');
  rawSqlite.exec('PRAGMA foreign_keys = ON;');

  const adapter = new SqliteAdapter(rawSqlite);
  await initSqliteSchema(adapter);
  setDatabaseClient(adapter);
  return adapter;
}

// ----------------------------------------------------------------------------
// PASSWORD SECURITY & ARGON2ID IMPLEMENTATION
// ----------------------------------------------------------------------------

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  return argon2id({
    password,
    salt,
    parallelism: 4,
    iterations: 3,
    memorySize: 65536, // 64 MB (identical to OWASP / legacy native Argon2id params)
    hashLength: 32,
    outputType: 'encoded',
  });
}

export function hashPasswordSync(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64);
  return `scrypt:${salt}:${derived.toString('hex')}`;
}

export interface PasswordVerificationResult {
  valid: boolean;
  needsUpgrade: boolean;
}

export async function verifyPassword(password: string, storedHash: string): Promise<PasswordVerificationResult> {
  if (!storedHash || !password) {
    return { valid: false, needsUpgrade: false };
  }

  // 1. Argon2id / Argon2 PHC format (verifies existing native argon2 & hash-wasm hashes using stored parameters)
  if (storedHash.startsWith('$argon2')) {
    try {
      const isValid = await argon2Verify({ password, hash: storedHash });
      return { valid: isValid, needsUpgrade: false };
    } catch {
      return { valid: false, needsUpgrade: false };
    }
  }

  // 2. Legacy scrypt format
  try {
    let salt: string;
    let key: string;
    const parts = storedHash.split(':');
    if (parts.length === 3 && parts[0] === 'scrypt') {
      salt = parts[1];
      key = parts[2];
    } else if (parts.length === 2) {
      salt = parts[0];
      key = parts[1];
    } else {
      return { valid: false, needsUpgrade: false };
    }

    const keyBuffer = Buffer.from(key, 'hex');
    const derived = crypto.scryptSync(password, salt, 64);
    const valid = crypto.timingSafeEqual(keyBuffer, derived);
    return { valid, needsUpgrade: valid };
  } catch {
    return { valid: false, needsUpgrade: false };
  }
}

export function generateId(prefix: string = ''): string {
  const rand = crypto.randomBytes(12).toString('hex');
  return prefix ? `${prefix}_${rand}` : rand;
}

// ----------------------------------------------------------------------------
// LOG SANITIZATION & ASYNC AUDIT LOGGING
// ----------------------------------------------------------------------------

export function sanitizeDetails(details: Record<string, unknown>): Record<string, unknown> {
  if (!details || typeof details !== 'object') {
    return {};
  }
  const sanitized: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    const lowerKey = k.toLowerCase();
    if (
      lowerKey.includes('password') ||
      lowerKey.includes('secret') ||
      lowerKey.includes('token') ||
      lowerKey.includes('key') ||
      lowerKey.includes('pin')
    ) {
      sanitized[k] = '***MASKED_CREDENTIAL***';
    } else if (lowerKey.includes('national_id') || lowerKey.includes('nationalid')) {
      const str = String(v || '');
      sanitized[k] = str.length > 4 ? `***${str.slice(-4)}` : '***MASKED***';
    } else if (typeof v === 'object' && v !== null) {
      sanitized[k] = sanitizeDetails(v as Record<string, unknown>);
    } else {
      sanitized[k] = v;
    }
  }
  return sanitized;
}

export async function logAudit(
  actorId: string | null,
  action: string,
  resourceType: string,
  resourceId: string | null,
  details: Record<string, unknown> = {},
  ipAddress: string = '127.0.0.1'
): Promise<void> {
  try {
    const safeDetails = sanitizeDetails(details);
    await db.execute(
      `INSERT INTO audit_logs (id, actor_id, action, resource_type, resource_id, ip_address, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        generateId('aud'),
        actorId,
        action,
        resourceType,
        resourceId,
        ipAddress,
        JSON.stringify(safeDetails),
      ]
    );
  } catch (err: any) {
    console.warn('[AURUM-AUDIT] Failed writing audit log:', err.message);
  }
}

// ----------------------------------------------------------------------------
// FINANCIAL INVARIANT AUDIT ROUTINE (ASYNC)
// ----------------------------------------------------------------------------

export interface WalletTxAccountingEffect {
  availDelta: number;
  promoDelta: number;
  reservedDelta: number;
  paidDelta: number;
  bucket: 'AVAILABLE' | 'PROMOTIONAL' | 'RESERVED' | 'PAID' | 'PENDING_QA' | 'IGNORED';
  ruleApplied: string;
}

/**
 * Documented AURUM Accounting Formula (AURUM_WALLET_RECON_V3):
 *
 * Every ledger row in `wallet_transactions` has an explicit accounting effect determined strictly by
 * `(transaction_type, status, metadata_json)` rather than blindly summing `amount` or `balance_after - balance_before`:
 *
 *   1. Failed / Rejected (`status = 'FAILED'` or `TASK_EARNING_REJECTED`):
 *        -> `{ availDelta: 0, promoDelta: 0, reservedDelta: 0, paidDelta: 0 }`
 *   2. Pending Task QA (`TASK_EARNING_PENDING`, `status = 'PENDING'`):
 *        -> Lives in `wallets.pending_balance`; 0 effect on available/promo/reserved/paid.
 *   3. Reservation Hold (`WITHDRAWAL_RESERVED` with `status IN ('PENDING','COMPLETED')`, or `PAYOUT_RESERVED` with `status = 'COMPLETED'`):
 *        -> `{ availDelta: -|amount|, promoDelta: 0, reservedDelta: +|amount|, paidDelta: 0 }`
 *   4. Reservation Release (`PAYOUT_FAILED_RELEASE` with `status = 'COMPLETED'`):
 *        -> `{ availDelta: +|amount|, promoDelta: 0, reservedDelta: -|amount|, paidDelta: 0 }`
 *   5. Payout Settlement (`PAYOUT_DISBURSED` with `status = 'COMPLETED'`):
 *        -> `{ availDelta: 0, promoDelta: 0, reservedDelta: -|amount|, paidDelta: +|amount| }`
 *   6. Post-Settlement Payout Reversal (`PAYOUT_REVERSAL_CREDIT` / `WITHDRAWAL_PAYOUT_REVERSED` with `status IN ('COMPLETED','REVERSED')`):
 *        -> `{ availDelta: +|amount|, promoDelta: 0, reservedDelta: 0, paidDelta: -|amount| }`
 *   7. Promotional Bucket (`PROMOTIONAL_CREDIT` `COMPLETED`, `PROMOTIONAL_DEBIT` `COMPLETED|REVERSED`):
 *        -> `{ availDelta: 0, promoDelta: metadata.promoDelta ?? signedAmount, reservedDelta: 0, paidDelta: 0 }`
 *   8. Compensating Reversal (`COMPENSATING_REVERSAL` `REVERSED|COMPLETED`):
 *        -> Reverses either promotional or available bucket per `metadata_json.bucketTarget` / `balance_after - balance_before`.
 *   9. Available Credits (`TASK_EARNING_APPROVED`, `TASK_REWARD_CREDIT`, `MANUAL_DEPOSIT_CREDIT`, `REFUND_CREDIT`,
 *      `PAYMENT_CORRECTION_CREDIT`, `VERIFIED_EXTERNAL_FUNDING`, `OTHER_AUTHORIZED_CREDIT`, `REFERRAL_COMMISSION`, `TASK_REWARD` with `status = 'COMPLETED'`):
 *        -> `{ availDelta: +|amount|, promoDelta: 0, reservedDelta: 0, paidDelta: 0 }`
 *  10. Available Debits (`MANUAL_DEBIT`, `CORRECTION_ADJUSTMENT`, `MEMBERSHIP_PURCHASE`, `MEMBERSHIP_PAYMENT`, `MEMBERSHIP_WALLET_PAYMENT` with `status = 'COMPLETED'`):
 *        -> `{ availDelta: -|amount|, promoDelta: 0, reservedDelta: 0, paidDelta: 0 }`
 *  11. Other `PENDING` rows:
 *        -> `{ availDelta: 0, promoDelta: 0, reservedDelta: 0, paidDelta: 0 }` (never alters settled buckets).
 *
 * Wallet Balance Equations Required for `BALANCED`:
 *   - `wallets.available_balance == Σ availDelta`
 *   - `wallets.promotional_balance == Σ promoDelta`
 *   - `wallets.reserved_payout_balance == Σ reservedDelta`
 *   - `wallets.reserved_payout_balance == Σ open(wallet_withdrawal_requests: PENDING|APPROVED|PROCESSING|RECONCILIATION_REQUIRED) + Σ pending(payout_items: PENDING)`
 *   - `wallets.total_paid_earnings == Σ paidDelta`
 *   - `wallets.total_paid_earnings == Σ settled(wallet_withdrawal_requests: COMPLETED) + Σ settled(payout_items: SETTLED)`
 *   - Withdrawal event records (`wallet_withdrawal_events`) must match lifecycle terminal/non-terminal state without duplicate settlement or release IDs.
 */
export function classifyWalletLedgerTx(tx: any): WalletTxAccountingEffect {
  const txType = String(tx.transaction_type || '').trim().toUpperCase();
  const txStatus = String(tx.status || 'COMPLETED').trim().toUpperCase();
  const rawAmount = Number(tx.amount || 0);
  const absAmount = Math.abs(rawAmount);
  const balDelta = Number(tx.balance_after || 0) - Number(tx.balance_before || 0);

  let parsedMeta: any = null;
  if (tx.metadata_json) {
    try {
      parsedMeta = typeof tx.metadata_json === 'string' ? JSON.parse(tx.metadata_json) : tx.metadata_json;
    } catch {
      parsedMeta = null;
    }
  }
  const metaPromoDelta = typeof parsedMeta?.promoDelta === 'number' ? Number(parsedMeta.promoDelta) : null;
  const metaBucketTarget = String(parsedMeta?.bucketTarget || '').trim().toUpperCase();

  if (txStatus === 'FAILED' || txType === 'TASK_EARNING_REJECTED') {
    return {
      availDelta: 0,
      promoDelta: 0,
      reservedDelta: 0,
      paidDelta: 0,
      bucket: 'IGNORED',
      ruleApplied: 'FAILED_OR_REJECTED_NO_EFFECT',
    };
  }

  if (txType === 'TASK_EARNING_PENDING') {
    return {
      availDelta: 0,
      promoDelta: 0,
      reservedDelta: 0,
      paidDelta: 0,
      bucket: 'PENDING_QA',
      ruleApplied: 'PENDING_TASK_QA_SEPARATE_BUCKET',
    };
  }

  if (txType === 'WITHDRAWAL_RESERVED' && (txStatus === 'PENDING' || txStatus === 'COMPLETED')) {
    return {
      availDelta: -absAmount,
      promoDelta: 0,
      reservedDelta: absAmount,
      paidDelta: 0,
      bucket: 'RESERVED',
      ruleApplied: 'WITHDRAWAL_RESERVE_HOLD',
    };
  }

  if (txType === 'PAYOUT_RESERVED' && (txStatus === 'COMPLETED' || txStatus === 'PENDING')) {
    return {
      availDelta: -absAmount,
      promoDelta: 0,
      reservedDelta: absAmount,
      paidDelta: 0,
      bucket: 'RESERVED',
      ruleApplied: 'FRIDAY_BATCH_RESERVE_HOLD',
    };
  }

  if (txType === 'PAYOUT_FAILED_RELEASE' && txStatus === 'COMPLETED') {
    return {
      availDelta: absAmount,
      promoDelta: 0,
      reservedDelta: -absAmount,
      paidDelta: 0,
      bucket: 'AVAILABLE',
      ruleApplied: 'RESERVED_WITHDRAWAL_RELEASE',
    };
  }

  if (txType === 'PAYOUT_DISBURSED' && txStatus === 'COMPLETED') {
    if (String(tx.direction || '').toUpperCase() === 'DEBIT') {
      return {
        availDelta: -absAmount,
        promoDelta: 0,
        reservedDelta: 0,
        paidDelta: 0,
        bucket: 'AVAILABLE',
        ruleApplied: 'LEGACY_DIRECT_PAYOUT_DEBIT',
      };
    }
    return {
      availDelta: 0,
      promoDelta: 0,
      reservedDelta: -absAmount,
      paidDelta: absAmount,
      bucket: 'PAID',
      ruleApplied: 'PAYOUT_DISBURSEMENT_SETTLEMENT',
    };
  }

  if (
    (txType === 'PAYOUT_REVERSAL_CREDIT' || txType === 'WITHDRAWAL_PAYOUT_REVERSED') &&
    (txStatus === 'COMPLETED' || txStatus === 'REVERSED')
  ) {
    return {
      availDelta: absAmount,
      promoDelta: 0,
      reservedDelta: 0,
      paidDelta: -absAmount,
      bucket: 'PAID',
      ruleApplied: 'COMPLETED_PAYOUT_REVERSAL',
    };
  }

  if (txType === 'PROMOTIONAL_CREDIT' && (txStatus === 'COMPLETED' || txStatus === 'REVERSED')) {
    return {
      availDelta: 0,
      promoDelta: metaPromoDelta !== null ? metaPromoDelta : absAmount,
      reservedDelta: 0,
      paidDelta: 0,
      bucket: 'PROMOTIONAL',
      ruleApplied: 'PROMOTIONAL_CREDIT',
    };
  }

  if (txType === 'PROMOTIONAL_DEBIT' && (txStatus === 'COMPLETED' || txStatus === 'REVERSED')) {
    return {
      availDelta: 0,
      promoDelta: metaPromoDelta !== null ? metaPromoDelta : -absAmount,
      reservedDelta: 0,
      paidDelta: 0,
      bucket: 'PROMOTIONAL',
      ruleApplied: 'PROMOTIONAL_DEBIT',
    };
  }

  if (txType === 'COMPENSATING_REVERSAL' && (txStatus === 'REVERSED' || txStatus === 'COMPLETED')) {
    if (metaBucketTarget === 'PROMOTIONAL' || (balDelta === 0 && metaPromoDelta !== null && metaPromoDelta !== 0)) {
      return {
        availDelta: 0,
        promoDelta: metaPromoDelta !== null ? metaPromoDelta : rawAmount,
        reservedDelta: 0,
        paidDelta: 0,
        bucket: 'PROMOTIONAL',
        ruleApplied: 'COMPENSATING_REVERSAL_PROMOTIONAL',
      };
    }
    return {
      availDelta: balDelta !== 0 ? balDelta : rawAmount,
      promoDelta: 0,
      reservedDelta: 0,
      paidDelta: 0,
      bucket: 'AVAILABLE',
      ruleApplied: 'COMPENSATING_REVERSAL_AVAILABLE',
    };
  }

  if (txStatus !== 'COMPLETED') {
    return {
      availDelta: 0,
      promoDelta: 0,
      reservedDelta: 0,
      paidDelta: 0,
      bucket: 'IGNORED',
      ruleApplied: `NON_COMPLETED_${txStatus}_NO_SETTLED_EFFECT`,
    };
  }

  if (
    [
      'TASK_EARNING_APPROVED',
      'TASK_REWARD_CREDIT',
      'TASK_REWARD',
      'MANUAL_DEPOSIT_CREDIT',
      'REFUND_CREDIT',
      'PAYMENT_CORRECTION_CREDIT',
      'VERIFIED_EXTERNAL_FUNDING',
      'OTHER_AUTHORIZED_CREDIT',
      'REFERRAL_COMMISSION',
    ].includes(txType)
  ) {
    return {
      availDelta: absAmount,
      promoDelta: 0,
      reservedDelta: 0,
      paidDelta: 0,
      bucket: 'AVAILABLE',
      ruleApplied: `COMPLETED_CREDIT_${txType}`,
    };
  }

  if (
    [
      'MANUAL_DEBIT',
      'CORRECTION_ADJUSTMENT',
      'MEMBERSHIP_PURCHASE',
      'MEMBERSHIP_PAYMENT',
      'MEMBERSHIP_WALLET_PAYMENT',
      'REFERRAL_REVERSAL_DEBIT',
    ].includes(txType)
  ) {
    return {
      availDelta: -absAmount,
      promoDelta: 0,
      reservedDelta: 0,
      paidDelta: 0,
      bucket: 'AVAILABLE',
      ruleApplied: `COMPLETED_DEBIT_${txType}`,
    };
  }

  return {
    availDelta: balDelta,
    promoDelta: 0,
    reservedDelta: 0,
    paidDelta: 0,
    bucket: 'AVAILABLE',
    ruleApplied: `FALLBACK_COMPLETED_${txType || 'UNKNOWN'}`,
  };
}

export interface WalletLedgerVerification {
  walletId: string;
  userId: string;
  currency: string;
  formulaVersion: string;
  accountingFormula: string;
  isBalanced: boolean;
  computedSum: number;
  computedAvailableBalance: number;
  computedPromotionalBalance: number;
  computedReservedBalance: number;
  expectedReservedFromRecords: number;
  computedTotalPaid: number;
  expectedPaidFromRecords: number;
  availableBalance: number;
  promotionalBalance: number;
  reservedBalance: number;
  totalPaid: number;
  discrepancy: number;
  availableDiscrepancy: number;
  promotionalDiscrepancy: number;
  reservedDiscrepancy: number;
  reservedRecordsDiscrepancy: number;
  paidDiscrepancy: number;
  paidRecordsDiscrepancy: number;
  discrepancies: string[];
  withdrawalSummary: {
    pendingAmount: number;
    pendingCount: number;
    approvedAmount: number;
    approvedCount: number;
    processingAmount: number;
    processingCount: number;
    reconciliationAmount: number;
    reconciliationCount: number;
    completedAmount: number;
    completedCount: number;
    reversalPendingAmount: number;
    reversalPendingCount: number;
    reversalReconciliationAmount: number;
    reversalReconciliationCount: number;
    failedAmount: number;
    failedCount: number;
    cancelledAmount: number;
    cancelledCount: number;
    rejectedAmount: number;
    rejectedCount: number;
    reversedAmount: number;
    reversedCount: number;
    openPayoutItemsAmount: number;
    settledPayoutItemsAmount: number;
    failedPayoutItemsAmount: number;
    linkedBatchWithdrawalsCount: number;
    linkedBatchWithdrawalsOpenAmount: number;
    linkedBatchWithdrawalsCompletedAmount: number;
    linkedBatchWithdrawalsReversedAmount: number;
    unlinkedOpenPayoutItemsCount: number;
    unlinkedSettledPayoutItemsCount: number;
  };
  eventIntegrity: {
    withdrawalsChecked: number;
    totalEvents: number;
    missingEvents: number;
    duplicateSettlements: number;
    duplicateReleases: number;
  };
  ledgerBreakdown: {
    availableCredits: number;
    availableDebits: number;
    promoCredits: number;
    promoDebits: number;
    reservedHolds: number;
    reservedReleases: number;
    payoutDisbursed: number;
    payoutReversals: number;
    pendingTaskEarnings: number;
    failedOrIgnoredCount: number;
  };
}

export async function verifyWalletLedgerInvariants(userId: string): Promise<WalletLedgerVerification> {
  const wallet = await db.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [userId]);
  if (!wallet) {
    throw new Error(`Wallet not found for user: ${userId}`);
  }

  const walletCurrency = String(wallet.currency || 'USD').trim().toUpperCase();

  const [txs, withdrawals, payoutItems, wdrEvents] = await Promise.all([
    db.queryAll<any>(
      `SELECT id, transaction_type, amount, balance_before, balance_after, direction, status, is_withdrawable, metadata_json
       FROM wallet_transactions
       WHERE user_id = ?
       ORDER BY created_at ASC, id ASC`,
      [userId]
    ),
    db.queryAll<any>(
      `SELECT id, request_reference, amount, currency, status, payout_batch_id, payout_item_id,
              reserve_tx_id, disburse_tx_id, reversal_tx_id, reversed_payout_tx_id, external_reference
       FROM wallet_withdrawal_requests
       WHERE user_id = ?`,
      [userId]
    ),
    db.queryAll<any>(
      `SELECT pi.id, pi.batch_id, pi.wallet_id, pi.amount, pi.currency, pi.status, pi.provider_reference,
              pb.status AS batch_status
       FROM payout_items pi
       LEFT JOIN payout_batches pb ON pi.batch_id = pb.id
       WHERE pi.user_id = ?`,
      [userId]
    ),
    db.queryAll<any>(
      `SELECT id, withdrawal_id, action, from_status, to_status
       FROM wallet_withdrawal_events
       WHERE user_id = ?
       ORDER BY created_at ASC, id ASC`,
      [userId]
    ),
  ]);

  let computedAvailable = 0;
  let computedPromo = 0;
  let computedReserved = 0;
  let computedPaid = 0;

  let availableCredits = 0;
  let availableDebits = 0;
  let promoCredits = 0;
  let promoDebits = 0;
  let reservedHolds = 0;
  let reservedReleases = 0;
  let payoutDisbursed = 0;
  let payoutReversals = 0;
  let pendingTaskEarnings = 0;
  let failedOrIgnoredCount = 0;

  const txIdSet = new Set<string>();
  const discrepancies: string[] = [];

  for (const tx of txs) {
    txIdSet.add(tx.id);
    const eff = classifyWalletLedgerTx(tx);

    computedAvailable += eff.availDelta;
    computedPromo += eff.promoDelta;
    computedReserved += eff.reservedDelta;
    computedPaid += eff.paidDelta;

    if (eff.availDelta > 0) availableCredits += eff.availDelta;
    if (eff.availDelta < 0) availableDebits += Math.abs(eff.availDelta);
    if (eff.promoDelta > 0) promoCredits += eff.promoDelta;
    if (eff.promoDelta < 0) promoDebits += Math.abs(eff.promoDelta);
    if (eff.reservedDelta > 0) reservedHolds += eff.reservedDelta;
    if (eff.reservedDelta < 0 && eff.ruleApplied === 'RESERVED_WITHDRAWAL_RELEASE') {
      reservedReleases += Math.abs(eff.reservedDelta);
    }
    if (eff.paidDelta > 0) payoutDisbursed += eff.paidDelta;
    if (eff.paidDelta < 0) payoutReversals += Math.abs(eff.paidDelta);

    if (eff.bucket === 'PENDING_QA') {
      pendingTaskEarnings += Math.max(0, Number(tx.amount || 0));
    } else if (eff.bucket === 'IGNORED') {
      failedOrIgnoredCount += 1;
    }

    // Verify stored balance_after - balance_before aligns with classified availDelta for ledger consistency
    const storedDelta = Number(tx.balance_after || 0) - Number(tx.balance_before || 0);
    if (eff.availDelta !== storedDelta) {
      discrepancies.push(
        `Transaction ${tx.id} (${tx.transaction_type}/${tx.status}): classified available delta ${eff.availDelta} != stored delta ${storedDelta}`
      );
    }
  }

  const withdrawalSummary = {
    pendingAmount: 0,
    pendingCount: 0,
    approvedAmount: 0,
    approvedCount: 0,
    processingAmount: 0,
    processingCount: 0,
    reconciliationAmount: 0,
    reconciliationCount: 0,
    completedAmount: 0,
    completedCount: 0,
    reversalPendingAmount: 0,
    reversalPendingCount: 0,
    reversalReconciliationAmount: 0,
    reversalReconciliationCount: 0,
    failedAmount: 0,
    failedCount: 0,
    cancelledAmount: 0,
    cancelledCount: 0,
    rejectedAmount: 0,
    rejectedCount: 0,
    reversedAmount: 0,
    reversedCount: 0,
    openPayoutItemsAmount: 0,
    settledPayoutItemsAmount: 0,
    failedPayoutItemsAmount: 0,
    linkedBatchWithdrawalsCount: 0,
    linkedBatchWithdrawalsOpenAmount: 0,
    linkedBatchWithdrawalsCompletedAmount: 0,
    linkedBatchWithdrawalsReversedAmount: 0,
    unlinkedOpenPayoutItemsCount: 0,
    unlinkedSettledPayoutItemsCount: 0,
  };

  const eventsByWdr = new Map<string, any[]>();
  for (const ev of wdrEvents) {
    const list = eventsByWdr.get(ev.withdrawal_id) || [];
    list.push(ev);
    eventsByWdr.set(ev.withdrawal_id, list);
  }

  const payoutItemById = new Map<string, any>();
  for (const pi of payoutItems) {
    payoutItemById.set(pi.id, pi);
  }
  const claimedPayoutItemIds = new Map<string, string>();

  const claimPayoutItemForWithdrawal = (w: any, pi: any) => {
    const existingWdrId = claimedPayoutItemIds.get(pi.id);
    if (existingWdrId && existingWdrId !== w.id) {
      discrepancies.push(
        `Duplicate payout_item_id ${pi.id} linked across withdrawals ${existingWdrId} and ${w.id}.`
      );
      return false;
    }
    claimedPayoutItemIds.set(pi.id, w.id);

    const wAmt = Number(w.amount || 0);
    const piAmt = Number(pi.amount || 0);
    if (wAmt !== piAmt) {
      discrepancies.push(
        `Withdrawal ${w.request_reference || w.id} amount (${wAmt}) mismatches linked payout_item ${pi.id} amount (${piAmt}).`
      );
    }

    const wSt = String(w.status || '').trim().toUpperCase();
    const piSt = String(pi.status || '').trim().toUpperCase();
    const isOpenWdr = ['PENDING', 'APPROVED', 'PROCESSING', 'BATCHED', 'RECONCILIATION_REQUIRED'].includes(wSt);
    const isPostSettlementReversalReview = ['REVERSAL_PENDING', 'REVERSAL_RECONCILIATION_REQUIRED'].includes(wSt);
    const isReleasedWdr = ['FAILED', 'CANCELLED', 'REJECTED'].includes(wSt);

    if (isOpenWdr && !['PENDING', 'PROCESSING'].includes(piSt)) {
      discrepancies.push(
        `Open withdrawal ${w.request_reference || w.id} (${wSt}) has incompatible linked payout_item ${pi.id} status (${piSt}).`
      );
    } else if ((wSt === 'COMPLETED' || isPostSettlementReversalReview) && piSt !== 'SETTLED') {
      discrepancies.push(
        `${wSt} withdrawal ${w.request_reference || w.id} has linked payout_item ${pi.id} status (${piSt}), expected SETTLED.`
      );
    } else if (wSt === 'REVERSED' && piSt !== 'SETTLED') {
      discrepancies.push(
        `REVERSED withdrawal ${w.request_reference || w.id} has linked payout_item ${pi.id} status (${piSt}), expected SETTLED prior to reversal.`
      );
    } else if (isReleasedWdr && !['FAILED', 'CANCELLED'].includes(piSt)) {
      discrepancies.push(
        `Released withdrawal ${w.request_reference || w.id} (${wSt}) has linked payout_item ${pi.id} status (${piSt}), expected FAILED or CANCELLED.`
      );
    }

    withdrawalSummary.linkedBatchWithdrawalsCount += 1;
    if (isOpenWdr) withdrawalSummary.linkedBatchWithdrawalsOpenAmount += wAmt;
    else if (wSt === 'COMPLETED' || isPostSettlementReversalReview) {
      withdrawalSummary.linkedBatchWithdrawalsCompletedAmount += wAmt;
    } else if (wSt === 'REVERSED') {
      withdrawalSummary.linkedBatchWithdrawalsReversedAmount += wAmt;
    }
    return true;
  };

  // Pass 1: claim explicit w.payout_item_id links first
  for (const w of withdrawals) {
    const explicitItemId = w.payout_item_id ? String(w.payout_item_id).trim() : '';
    if (!explicitItemId) continue;
    const pi = payoutItemById.get(explicitItemId);
    if (!pi) {
      discrepancies.push(`Withdrawal ${w.request_reference || w.id} references missing payout_item_id ${explicitItemId}.`);
      continue;
    }
    if (w.payout_batch_id && String(w.payout_batch_id).trim() !== String(pi.batch_id || '').trim()) {
      discrepancies.push(
        `Withdrawal ${w.request_reference || w.id} payout_batch_id (${w.payout_batch_id}) mismatches linked payout_item ${pi.id} batch_id (${pi.batch_id}).`
      );
    }
    claimPayoutItemForWithdrawal(w, pi);
  }

  // Pass 2: claim secondary w.payout_batch_id links when payout_item_id is null/empty
  for (const w of withdrawals) {
    const explicitItemId = w.payout_item_id ? String(w.payout_item_id).trim() : '';
    const batchId = w.payout_batch_id ? String(w.payout_batch_id).trim() : '';
    if (explicitItemId || !batchId) continue;
    const wAmt = Number(w.amount || 0);
    const candidates = payoutItems.filter(
      (pi) => String(pi.batch_id || '').trim() === batchId && !claimedPayoutItemIds.has(pi.id)
    );
    const exactMatches = candidates.filter((pi) => Number(pi.amount || 0) === wAmt);
    let matched: any = null;
    if (exactMatches.length === 1) {
      matched = exactMatches[0];
    } else if (exactMatches.length === 0 && candidates.length === 1) {
      // A sole unclaimed item can be linked provisionally; claimPayoutItemForWithdrawal
      // validates the amount and records a discrepancy if it differs.
      matched = candidates[0];
    } else if (exactMatches.length > 1) {
      discrepancies.push(
        `Withdrawal ${w.request_reference || w.id} payout_batch_id ${batchId} has ${exactMatches.length} unclaimed payout_items with the same amount (${wAmt}); ambiguous link requires manual review.`
      );
      continue;
    } else if (candidates.length > 1) {
      discrepancies.push(
        `Withdrawal ${w.request_reference || w.id} payout_batch_id ${batchId} has ${candidates.length} unclaimed payout_items and no unique amount match (${wAmt}); ambiguous link requires manual review.`
      );
      continue;
    }
    if (!matched) {
      discrepancies.push(
        `Withdrawal ${w.request_reference || w.id} specifies payout_batch_id ${batchId} without a matching unclaimed payout_item.`
      );
      continue;
    }
    claimPayoutItemForWithdrawal(w, matched);
  }

  const seenDisburseTxIds = new Set<string>();
  const seenReleaseTxIds = new Set<string>();
  let missingEvents = 0;
  let duplicateSettlements = 0;
  let duplicateReleases = 0;

  for (const w of withdrawals) {
    const st = String(w.status || '').trim().toUpperCase();
    const amt = Number(w.amount || 0);
    const evList = eventsByWdr.get(w.id) || [];

    if (evList.length === 0) {
      missingEvents += 1;
      discrepancies.push(`Withdrawal ${w.request_reference || w.id} (${st}) has zero withdrawal event records.`);
    }

    if (w.disburse_tx_id) {
      if (seenDisburseTxIds.has(w.disburse_tx_id)) {
        duplicateSettlements += 1;
        discrepancies.push(`Duplicate disburse_tx_id ${w.disburse_tx_id} detected across withdrawals.`);
      }
      seenDisburseTxIds.add(w.disburse_tx_id);
      if (!txIdSet.has(w.disburse_tx_id)) {
        discrepancies.push(`Withdrawal ${w.request_reference || w.id} references missing disburse_tx_id ${w.disburse_tx_id}.`);
      }
    }

    if (w.reversal_tx_id) {
      if (seenReleaseTxIds.has(w.reversal_tx_id)) {
        duplicateReleases += 1;
        discrepancies.push(`Duplicate reversal_tx_id ${w.reversal_tx_id} detected across withdrawals.`);
      }
      seenReleaseTxIds.add(w.reversal_tx_id);
      if (!txIdSet.has(w.reversal_tx_id)) {
        discrepancies.push(`Withdrawal ${w.request_reference || w.id} references missing reversal_tx_id ${w.reversal_tx_id}.`);
      }
    }

    if (st !== 'REVERSED' && w.disburse_tx_id && w.reversal_tx_id) {
      discrepancies.push(`Withdrawal ${w.request_reference || w.id} has both disburse_tx_id and reversal_tx_id.`);
    }

    if (st === 'PENDING') {
      withdrawalSummary.pendingAmount += amt;
      withdrawalSummary.pendingCount += 1;
    } else if (st === 'APPROVED') {
      withdrawalSummary.approvedAmount += amt;
      withdrawalSummary.approvedCount += 1;
    } else if (st === 'PROCESSING' || st === 'BATCHED') {
      withdrawalSummary.processingAmount += amt;
      withdrawalSummary.processingCount += 1;
    } else if (st === 'RECONCILIATION_REQUIRED') {
      withdrawalSummary.reconciliationAmount += amt;
      withdrawalSummary.reconciliationCount += 1;
    } else if (st === 'COMPLETED' || st === 'REVERSAL_PENDING' || st === 'REVERSAL_RECONCILIATION_REQUIRED') {
      if (st === 'COMPLETED') {
        withdrawalSummary.completedAmount += amt;
        withdrawalSummary.completedCount += 1;
      } else if (st === 'REVERSAL_PENDING') {
        withdrawalSummary.reversalPendingAmount += amt;
        withdrawalSummary.reversalPendingCount += 1;
      } else {
        withdrawalSummary.reversalReconciliationAmount += amt;
        withdrawalSummary.reversalReconciliationCount += 1;
      }
      if (!w.disburse_tx_id || !w.external_reference) {
        discrepancies.push(`${st} withdrawal ${w.request_reference || w.id} lacks disburse_tx_id or external_reference.`);
      }
      if (!evList.some((ev) => String(ev.action).toUpperCase() === 'CONFIRM_SETTLEMENT' || String(ev.to_status).toUpperCase() === 'COMPLETED')) {
        discrepancies.push(`${st} withdrawal ${w.request_reference || w.id} lacks settlement event record.`);
      }
    } else if (st === 'FAILED') {
      withdrawalSummary.failedAmount += amt;
      withdrawalSummary.failedCount += 1;
      if (!w.reversal_tx_id) {
        discrepancies.push(`FAILED withdrawal ${w.request_reference || w.id} lacks release transaction ID.`);
      }
    } else if (st === 'CANCELLED') {
      withdrawalSummary.cancelledAmount += amt;
      withdrawalSummary.cancelledCount += 1;
      if (!w.reversal_tx_id) {
        discrepancies.push(`CANCELLED withdrawal ${w.request_reference || w.id} lacks release transaction ID.`);
      }
    } else if (st === 'REJECTED') {
      withdrawalSummary.rejectedAmount += amt;
      withdrawalSummary.rejectedCount += 1;
      if (!w.reversal_tx_id) {
        discrepancies.push(`REJECTED withdrawal ${w.request_reference || w.id} lacks release transaction ID.`);
      }
    } else if (st === 'REVERSED') {
      withdrawalSummary.reversedAmount += amt;
      withdrawalSummary.reversedCount += 1;
      if (!w.reversed_payout_tx_id || !txIdSet.has(w.reversed_payout_tx_id)) {
        discrepancies.push(`REVERSED withdrawal ${w.request_reference || w.id} lacks valid reversed_payout_tx_id.`);
      }
      if (
        !evList.some((ev) =>
          ['REVERSE_PAYOUT', 'VERIFY_PAYOUT_REVERSAL', 'APPROVE_PAYOUT_REVERSAL'].includes(
            String(ev.action).toUpperCase()
          ) || String(ev.to_status).toUpperCase() === 'REVERSED'
        )
      ) {
        discrepancies.push(`REVERSED withdrawal ${w.request_reference || w.id} lacks reversal verification event record.`);
      }
    }
  }

  // Only include UNLINKED payout_items so withdrawals represented in BOTH wallet_withdrawal_requests
  // and payout_items are counted strictly once in reserved and paid totals.
  for (const pi of payoutItems) {
    if (claimedPayoutItemIds.has(pi.id)) {
      continue;
    }
    const st = String(pi.status || '').trim().toUpperCase();
    const amt = Number(pi.amount || 0);
    if (st === 'PENDING' || st === 'PROCESSING') {
      withdrawalSummary.openPayoutItemsAmount += amt;
      withdrawalSummary.unlinkedOpenPayoutItemsCount += 1;
    } else if (st === 'SETTLED') {
      withdrawalSummary.settledPayoutItemsAmount += amt;
      withdrawalSummary.unlinkedSettledPayoutItemsCount += 1;
    } else if (st === 'FAILED') {
      withdrawalSummary.failedPayoutItemsAmount += amt;
    }
  }

  const available = Number(wallet.available_balance || 0);
  const promotional = Number(wallet.promotional_balance || 0);
  const reserved = Number(wallet.reserved_payout_balance || 0);
  const totalPaid = Number(wallet.total_paid_earnings || 0);

  const expectedReservedFromRecords =
    withdrawalSummary.pendingAmount +
    withdrawalSummary.approvedAmount +
    withdrawalSummary.processingAmount +
    withdrawalSummary.reconciliationAmount +
    withdrawalSummary.openPayoutItemsAmount;

  const expectedPaidFromRecords =
    withdrawalSummary.completedAmount +
    withdrawalSummary.reversalPendingAmount +
    withdrawalSummary.reversalReconciliationAmount +
    withdrawalSummary.settledPayoutItemsAmount;

  const availableDiscrepancy = computedAvailable - available;
  const promotionalDiscrepancy = computedPromo - promotional;
  const reservedDiscrepancy = computedReserved - reserved;
  const reservedRecordsDiscrepancy = expectedReservedFromRecords - reserved;
  const paidDiscrepancy = computedPaid - totalPaid;
  const paidRecordsDiscrepancy = expectedPaidFromRecords - totalPaid;

  if (availableDiscrepancy !== 0) {
    discrepancies.push(`Available balance mismatch: ledger=${computedAvailable} vs stored=${available} (diff=${availableDiscrepancy})`);
  }
  if (promotionalDiscrepancy !== 0) {
    discrepancies.push(`Promotional balance mismatch: ledger=${computedPromo} vs stored=${promotional} (diff=${promotionalDiscrepancy})`);
  }
  if (reservedDiscrepancy !== 0) {
    discrepancies.push(`Reserved payout ledger mismatch: ledger=${computedReserved} vs stored=${reserved} (diff=${reservedDiscrepancy})`);
  }
  if (reservedRecordsDiscrepancy !== 0) {
    discrepancies.push(`Reserved payout records mismatch: openWithdrawals+openBatchItems=${expectedReservedFromRecords} vs stored=${reserved}`);
  }
  if (paidDiscrepancy !== 0) {
    discrepancies.push(`Total paid ledger mismatch: ledger=${computedPaid} vs stored=${totalPaid} (diff=${paidDiscrepancy})`);
  }
  if (paidRecordsDiscrepancy !== 0) {
    discrepancies.push(`Total paid records mismatch: completedWithdrawals+settledBatchItems=${expectedPaidFromRecords} vs stored=${totalPaid}`);
  }

  const discrepancy =
    Math.abs(availableDiscrepancy) +
    Math.abs(promotionalDiscrepancy) +
    Math.abs(reservedDiscrepancy) +
    Math.abs(reservedRecordsDiscrepancy) +
    Math.abs(paidDiscrepancy) +
    Math.abs(paidRecordsDiscrepancy);
  const computedSum = availableCredits - availableDebits;

  return {
    walletId: wallet.id,
    userId,
    currency: walletCurrency,
    formulaVersion: 'AURUM_WALLET_RECON_V3',
    accountingFormula:
      'available=Σ(availDelta); promo=Σ(promoDelta); reserved=Σ(reservedDelta)==openWithdrawals+openBatchItems; totalPaid=Σ(paidDelta)==completedWithdrawals+settledBatchItems',
    isBalanced: discrepancies.length === 0 && discrepancy === 0,
    computedSum,
    computedAvailableBalance: computedAvailable,
    computedPromotionalBalance: computedPromo,
    computedReservedBalance: computedReserved,
    expectedReservedFromRecords,
    computedTotalPaid: computedPaid,
    expectedPaidFromRecords,
    availableBalance: available,
    promotionalBalance: promotional,
    reservedBalance: reserved,
    totalPaid,
    discrepancy,
    availableDiscrepancy,
    promotionalDiscrepancy,
    reservedDiscrepancy,
    reservedRecordsDiscrepancy,
    paidDiscrepancy,
    paidRecordsDiscrepancy,
    discrepancies,
    withdrawalSummary,
    eventIntegrity: {
      withdrawalsChecked: withdrawals.length,
      totalEvents: wdrEvents.length,
      missingEvents,
      duplicateSettlements,
      duplicateReleases,
    },
    ledgerBreakdown: {
      availableCredits,
      availableDebits,
      promoCredits,
      promoDebits,
      reservedHolds,
      reservedReleases,
      payoutDisbursed,
      payoutReversals,
      pendingTaskEarnings,
      failedOrIgnoredCount,
    },
  };
}

// ----------------------------------------------------------------------------
// DEV-ONLY SQLITE SCHEMA INITIALIZATION
// ----------------------------------------------------------------------------

export async function initSqliteSchema(targetDb: IDatabaseClient): Promise<void> {
  if (targetDb.engine === 'mysql') {
    await targetDb.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(100) PRIMARY KEY,
        name VARCHAR(150) NOT NULL,
        applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        checksum VARCHAR(64)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    return;
  }

  await targetDb.exec(`
    CREATE TABLE IF NOT EXISTS roles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS permissions (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      module TEXT NOT NULL,
      description TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS role_permissions (
      role_id TEXT NOT NULL,
      permission_id TEXT NOT NULL,
      PRIMARY KEY (role_id, permission_id),
      FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE,
      FOREIGN KEY (permission_id) REFERENCES permissions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      phone_number TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      must_rotate_password INTEGER NOT NULL DEFAULT 0,
      password_rotated_at DATETIME,
      google_sub TEXT,
      auth_provider TEXT NOT NULL DEFAULT 'LOCAL',
      status TEXT DEFAULT 'ACTIVE',
      is_demo INTEGER NOT NULL DEFAULT 0,
      email_verified_at DATETIME,
      phone_verified_at DATETIME,
      failed_login_attempts INTEGER DEFAULT 0,
      locked_until DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      deleted_at DATETIME
    );

    CREATE TABLE IF NOT EXISTS user_profiles (
      user_id TEXT PRIMARY KEY,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      national_id TEXT UNIQUE,
      country_code TEXT DEFAULT 'CD',
      city TEXT DEFAULT 'Kinshasa',
      avatar_url TEXT,
      preferred_currency TEXT DEFAULT 'USD',
      momo_number TEXT,
      momo_account_name TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS user_roles (
      user_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      assigned_by TEXT,
      assigned_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, role_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS user_kyc (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      document_type TEXT NOT NULL,
      document_number TEXT NOT NULL,
      document_front_url TEXT,
      document_back_url TEXT,
      status TEXT DEFAULT 'UNSUBMITTED',
      rejection_reason TEXT,
      verified_by TEXT,
      verified_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS login_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      session_token TEXT NOT NULL UNIQUE,
      ip_address TEXT,
      user_agent TEXT,
      expires_at DATETIME NOT NULL,
      is_revoked INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS membership_plans (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      price_rwf INTEGER NOT NULL,
      price_cdf INTEGER DEFAULT NULL,
      price_usd INTEGER NOT NULL,
      billing_period_days INTEGER DEFAULT 30,
      max_concurrent_assignments INTEGER DEFAULT 3,
      support_tier TEXT DEFAULT 'STANDARD',
      features_json TEXT,
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      status TEXT DEFAULT 'PENDING',
      starts_at DATETIME NOT NULL,
      expires_at DATETIME NOT NULL,
      auto_renew INTEGER DEFAULT 1,
      cancelled_at DATETIME,
      cancellation_reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (plan_id) REFERENCES membership_plans(id)
    );

    CREATE TABLE IF NOT EXISTS membership_payments (
      id TEXT PRIMARY KEY,
      subscription_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      wallet_id TEXT,
      wallet_transaction_id TEXT,
      amount INTEGER NOT NULL,
      currency TEXT DEFAULT 'USD',
      payment_method TEXT DEFAULT 'CARD',
      provider_reference TEXT,
      idempotency_key TEXT,
      external_transaction_id TEXT,
      status TEXT DEFAULT 'PENDING',
      failure_reason TEXT,
      paid_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (subscription_id) REFERENCES subscriptions(id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (wallet_id) REFERENCES wallets(id),
      FOREIGN KEY (wallet_transaction_id) REFERENCES wallet_transactions(id)
    );

    CREATE TABLE IF NOT EXISTS subscription_events (
      id TEXT PRIMARY KEY,
      subscription_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      notes TEXT,
      metadata_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (subscription_id) REFERENCES subscriptions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS task_categories (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      icon TEXT DEFAULT 'CheckCircle',
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS company_funds (
      id TEXT PRIMARY KEY,
      fund_reference TEXT UNIQUE,
      source_name TEXT NOT NULL,
      allocated_amount INTEGER NOT NULL,
      remaining_amount INTEGER NOT NULL,
      reserved_amount INTEGER NOT NULL DEFAULT 0,
      spent_amount INTEGER NOT NULL DEFAULT 0,
      released_amount INTEGER NOT NULL DEFAULT 0,
      adjusted_amount INTEGER NOT NULL DEFAULT 0,
      currency TEXT DEFAULT 'USD',
      status TEXT NOT NULL DEFAULT 'DRAFT',
      funding_purpose TEXT,
      contract_reference TEXT,
      actual_funding_date TEXT,
      evidence_reference TEXT,
      evidence_notes TEXT,
      notes TEXT,
      created_by TEXT,
      submitted_by TEXT,
      submitted_at DATETIME,
      verified_by TEXT,
      verified_at DATETIME,
      verification_notes TEXT,
      approved_by TEXT,
      approved_at DATETIME,
      approval_notes TEXT,
      rejected_by TEXT,
      rejected_at DATETIME,
      rejection_reason TEXT,
      suspended_by TEXT,
      suspended_at DATETIME,
      suspension_reason TEXT,
      closed_by TEXT,
      closed_at DATETIME,
      closure_reason TEXT,
      updated_by TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS company_fund_transactions (
      id TEXT PRIMARY KEY,
      fund_id TEXT NOT NULL,
      transaction_reference TEXT NOT NULL UNIQUE,
      transaction_type TEXT NOT NULL,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      available_before INTEGER NOT NULL,
      available_after INTEGER NOT NULL,
      reserved_before INTEGER NOT NULL,
      reserved_after INTEGER NOT NULL,
      spent_before INTEGER NOT NULL,
      spent_after INTEGER NOT NULL,
      released_before INTEGER NOT NULL DEFAULT 0,
      released_after INTEGER NOT NULL DEFAULT 0,
      task_id TEXT,
      submission_id TEXT,
      actor_id TEXT NOT NULL,
      notes TEXT,
      evidence_reference TEXT,
      metadata_json TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (fund_id) REFERENCES company_funds(id) ON DELETE RESTRICT,
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE RESTRICT,
      FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS company_fund_events (
      id TEXT PRIMARY KEY,
      fund_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_role TEXT,
      notes TEXT,
      evidence_reference TEXT,
      metadata_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (fund_id) REFERENCES company_funds(id) ON DELETE RESTRICT,
      FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      category_id TEXT NOT NULL,
      funding_source_type TEXT NOT NULL DEFAULT 'COMPANY',
      funding_source_id TEXT,
      client_id TEXT,
      funding_account_id TEXT,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      instructions TEXT NOT NULL,
      required_qualifications TEXT,
      country_eligibility TEXT NOT NULL DEFAULT 'Democratic Republic of the Congo',
      reward_amount INTEGER NOT NULL,
      currency TEXT DEFAULT 'USD',
      max_assignments INTEGER NOT NULL DEFAULT 50,
      total_budget INTEGER NOT NULL DEFAULT 0,
      funding_status TEXT NOT NULL DEFAULT 'UNFUNDED',
      approval_status TEXT NOT NULL DEFAULT 'DRAFT',
      active_assignments_count INTEGER DEFAULT 0,
      completed_assignments_count INTEGER DEFAULT 0,
      estimated_minutes INTEGER DEFAULT 20,
      deadline_hours INTEGER DEFAULT 48,
      submission_deadline DATETIME,
      evidence_requirements TEXT NOT NULL,
      attachments_json TEXT,
      status TEXT DEFAULT 'DRAFT',
      submitted_for_approval_at DATETIME,
      approved_by TEXT,
      approved_at DATETIME,
      rejected_by TEXT,
      rejected_at DATETIME,
      rejection_reason TEXT,
      review_notes TEXT,
      created_by TEXT NOT NULL,
      published_at DATETIME,
      cancelled_at DATETIME,
      is_demo INTEGER NOT NULL DEFAULT 0,
      is_demo_enabled INTEGER NOT NULL DEFAULT 1,
      demo_client_name TEXT,
      market_country TEXT NOT NULL DEFAULT 'CD',
      location_city TEXT DEFAULT 'Kinshasa',
      work_mode TEXT NOT NULL DEFAULT 'FIELD',
      difficulty TEXT NOT NULL DEFAULT 'MEDIUM',
      deliverable_summary TEXT,
      submission_format TEXT,
      review_criteria TEXT,
      expires_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (category_id) REFERENCES task_categories(id),
      FOREIGN KEY (funding_source_id) REFERENCES company_funds(id),
      FOREIGN KEY (created_by) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS task_budgets (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL UNIQUE,
      funding_source_type TEXT NOT NULL DEFAULT 'COMPANY',
      client_id TEXT,
      funding_account_id TEXT,
      total_allocated INTEGER NOT NULL,
      reserved_amount INTEGER NOT NULL DEFAULT 0,
      committed_amount INTEGER DEFAULT 0,
      disbursed_amount INTEGER DEFAULT 0,
      released_amount INTEGER NOT NULL DEFAULT 0,
      refunded_amount INTEGER NOT NULL DEFAULT 0,
      currency TEXT DEFAULT 'USD',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS task_reward_rules (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      rule_type TEXT NOT NULL,
      condition_json TEXT,
      multiplier REAL DEFAULT 1.0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS task_assignments (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      status TEXT DEFAULT 'ASSIGNED',
      is_demo INTEGER NOT NULL DEFAULT 0,
      demo_reward_simulated INTEGER NOT NULL DEFAULT 0,
      cancelled_at DATETIME,
      assigned_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      deadline_at DATETIME NOT NULL,
      completed_at DATETIME,
      FOREIGN KEY (task_id) REFERENCES tasks(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS task_submissions (
      id TEXT PRIMARY KEY,
      assignment_id TEXT NOT NULL UNIQUE,
      task_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      submission_text TEXT NOT NULL,
      evidence_url TEXT,
      evidence_file_name TEXT,
      metadata_json TEXT,
      status TEXT DEFAULT 'SUBMITTED',
      is_demo INTEGER NOT NULL DEFAULT 0,
      demo_reward_simulated INTEGER NOT NULL DEFAULT 0,
      reviewed_at DATETIME,
      reviewed_by TEXT,
      review_feedback TEXT,
      submitted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (assignment_id) REFERENCES task_assignments(id),
      FOREIGN KEY (task_id) REFERENCES tasks(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS task_reviews (
      id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL,
      reviewer_id TEXT NOT NULL,
      verdict TEXT NOT NULL,
      feedback TEXT NOT NULL,
      rejection_reason_code TEXT,
      reviewed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (submission_id) REFERENCES task_submissions(id),
      FOREIGN KEY (reviewer_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS wallets (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      currency TEXT DEFAULT 'USD',
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      pending_balance INTEGER DEFAULT 0,
      approved_balance INTEGER DEFAULT 0,
      available_balance INTEGER DEFAULT 0,
      promotional_balance INTEGER NOT NULL DEFAULT 0,
      reserved_payout_balance INTEGER DEFAULT 0,
      total_paid_earnings INTEGER DEFAULT 0,
      freeze_reason TEXT,
      frozen_by TEXT,
      frozen_at DATETIME,
      unfrozen_by TEXT,
      unfrozen_at DATETIME,
      updated_by TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS wallet_transactions (
      id TEXT PRIMARY KEY,
      transaction_reference TEXT UNIQUE,
      wallet_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      transaction_type TEXT NOT NULL,
      transaction_category TEXT,
      direction TEXT NOT NULL DEFAULT 'CREDIT',
      amount INTEGER NOT NULL,
      currency TEXT DEFAULT 'USD',
      status TEXT NOT NULL DEFAULT 'COMPLETED',
      balance_before INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      reference_type TEXT NOT NULL,
      reference_id TEXT NOT NULL,
      funding_source_type TEXT,
      funding_classification TEXT,
      is_withdrawable INTEGER NOT NULL DEFAULT 1,
      actor_id TEXT,
      description TEXT NOT NULL,
      reason TEXT,
      external_reference TEXT,
      reversed_transaction_id TEXT,
      metadata_json TEXT,
      idempotency_key TEXT UNIQUE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (wallet_id) REFERENCES wallets(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS wallet_freeze_history (
      id TEXT PRIMARY KEY,
      wallet_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      action TEXT NOT NULL,
      reason TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS wallet_adjustment_requests (
      id TEXT PRIMARY KEY,
      request_reference TEXT NOT NULL UNIQUE,
      wallet_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      transaction_type TEXT NOT NULL,
      funding_classification TEXT,
      funding_source_type TEXT NOT NULL,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      is_withdrawable INTEGER NOT NULL DEFAULT 1,
      reason TEXT NOT NULL,
      external_reference TEXT,
      target_transaction_id TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
      requires_dual_approval INTEGER NOT NULL DEFAULT 1,
      threshold_rwf INTEGER NOT NULL DEFAULT 5000,
      requested_by TEXT NOT NULL,
      approved_by TEXT,
      rejected_by TEXT,
      decision_notes TEXT,
      posted_transaction_id TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      decided_at DATETIME,
      FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS wallet_withdrawal_requests (
      id TEXT PRIMARY KEY,
      request_reference TEXT NOT NULL UNIQUE,
      wallet_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      destination_phone TEXT NOT NULL,
      destination_name TEXT,
      payout_method TEXT NOT NULL DEFAULT 'MANUAL_MOMO_VERIFIED',
      payout_channel TEXT,
      external_reference TEXT,
      evidence_reference TEXT,
      evidence_notes TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      payout_batch_id TEXT,
      payout_item_id TEXT,
      reserve_tx_id TEXT,
      disburse_tx_id TEXT,
      reversal_tx_id TEXT,
      failure_reason TEXT,
      review_notes TEXT,
      reviewed_by TEXT,
      reviewed_at DATETIME,
      approved_by TEXT,
      approved_at DATETIME,
      processed_by TEXT,
      processed_at DATETIME,
      verified_by TEXT,
      verified_at DATETIME,
      verification_notes TEXT,
      reconciled_by TEXT,
      reconciled_at DATETIME,
      reconciliation_notes TEXT,
      rejected_by TEXT,
      rejected_at DATETIME,
      failed_by TEXT,
      failed_at DATETIME,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS wallet_withdrawal_events (
      id TEXT PRIMARY KEY,
      withdrawal_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      action TEXT NOT NULL,
      from_status TEXT NOT NULL,
      to_status TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      payout_channel TEXT,
      external_reference TEXT,
      evidence_reference TEXT,
      notes TEXT,
      metadata_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (withdrawal_id) REFERENCES wallet_withdrawal_requests(id) ON DELETE RESTRICT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS wallet_statements (
      id TEXT PRIMARY KEY,
      statement_reference TEXT NOT NULL UNIQUE,
      wallet_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      period_type TEXT NOT NULL,
      period_start DATETIME NOT NULL,
      period_end DATETIME NOT NULL,
      opening_balance INTEGER NOT NULL DEFAULT 0,
      total_credits INTEGER NOT NULL DEFAULT 0,
      total_debits INTEGER NOT NULL DEFAULT 0,
      closing_balance INTEGER NOT NULL DEFAULT 0,
      transaction_count INTEGER NOT NULL DEFAULT 0,
      format TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS reward_approvals (
      id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL UNIQUE,
      task_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      reviewer_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      currency TEXT DEFAULT 'USD',
      funding_source_id TEXT,
      funding_source_type TEXT NOT NULL DEFAULT 'COMPANY',
      client_id TEXT,
      status TEXT DEFAULT 'RECORDED',
      approved_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (submission_id) REFERENCES task_submissions(id),
      FOREIGN KEY (task_id) REFERENCES tasks(id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (reviewer_id) REFERENCES users(id),
      FOREIGN KEY (funding_source_id) REFERENCES company_funds(id)
    );

    CREATE TABLE IF NOT EXISTS payout_batches (
      id TEXT PRIMARY KEY,
      batch_reference TEXT NOT NULL UNIQUE,
      scheduled_payout_date TEXT NOT NULL,
      payout_day TEXT DEFAULT 'Friday',
      currency TEXT DEFAULT 'USD',
      total_recipients INTEGER DEFAULT 0,
      total_amount INTEGER DEFAULT 0,
      status TEXT DEFAULT 'DRAFT',
      created_by TEXT NOT NULL,
      approved_by TEXT,
      approved_at DATETIME,
      executed_at DATETIME,
      completed_at DATETIME,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (created_by) REFERENCES users(id),
      FOREIGN KEY (approved_by) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS payout_items (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      wallet_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      currency TEXT DEFAULT 'USD',
      destination_phone TEXT NOT NULL,
      destination_name TEXT,
      provider TEXT DEFAULT 'PESAPAL',
      status TEXT DEFAULT 'PENDING',
      provider_reference TEXT,
      failure_message TEXT,
      settled_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (batch_id) REFERENCES payout_batches(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (wallet_id) REFERENCES wallets(id)
    );

    CREATE TABLE IF NOT EXISTS payment_attempts (
      id TEXT PRIMARY KEY,
      payout_item_id TEXT NOT NULL,
      attempt_number INTEGER DEFAULT 1,
      provider_endpoint TEXT,
      request_payload_json TEXT,
      response_payload_json TEXT,
      status_code INTEGER,
      is_successful INTEGER DEFAULT 0,
      attempted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (payout_item_id) REFERENCES payout_items(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS reconciliation_records (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      reconciled_by TEXT NOT NULL,
      approved_earnings_count INTEGER NOT NULL,
      total_calculated_amount INTEGER NOT NULL,
      total_provider_disbursed INTEGER NOT NULL,
      discrepancy_amount INTEGER DEFAULT 0,
      status TEXT DEFAULT 'BALANCED',
      report_notes TEXT,
      reconciled_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (batch_id) REFERENCES payout_batches(id),
      FOREIGN KEY (reconciled_by) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_id TEXT,
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT,
      ip_address TEXT,
      user_agent TEXT,
      details_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS fraud_flags (
      id TEXT PRIMARY KEY,
      target_user_id TEXT NOT NULL,
      target_submission_id TEXT,
      flag_type TEXT NOT NULL,
      severity TEXT DEFAULT 'MEDIUM',
      status TEXT DEFAULT 'OPEN' CHECK (status IS NULL OR status IN ('OPEN', 'UNDER_INVESTIGATION', 'DISMISSED', 'CONFIRMED', 'CLEARED', 'CONFIRMED_ABUSE')),
      evidence_summary TEXT,
      flagged_by TEXT,
      resolved_by TEXT,
      resolution_notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (target_user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS disputes (
      id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      status TEXT DEFAULT 'SUBMITTED',
      resolved_by TEXT,
      resolution_notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (submission_id) REFERENCES task_submissions(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      type TEXT DEFAULT 'INFO',
      is_read INTEGER DEFAULT 0,
      link_url TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS system_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      value_type TEXT DEFAULT 'STRING',
      category TEXT DEFAULT 'GENERAL',
      description TEXT,
      updated_by TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      checksum TEXT
    );

    CREATE TABLE IF NOT EXISTS external_clients (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      business_name TEXT NOT NULL,
      client_type TEXT NOT NULL DEFAULT 'BUSINESS',
      contact_person TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      phone_number TEXT NOT NULL,
      country TEXT NOT NULL DEFAULT 'Democratic Republic of the Congo',
      business_description TEXT NOT NULL,
      account_status TEXT NOT NULL DEFAULT 'PENDING_VERIFICATION',
      verification_status TEXT NOT NULL DEFAULT 'PENDING',
      verification_notes TEXT,
      reviewed_by TEXT,
      reviewed_at DATETIME,
      registered_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS client_funding_accounts (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL UNIQUE,
      currency TEXT NOT NULL DEFAULT 'USD',
      total_verified_deposits INTEGER NOT NULL DEFAULT 0,
      available_balance INTEGER NOT NULL DEFAULT 0,
      reserved_task_budget INTEGER NOT NULL DEFAULT 0,
      spent_task_budget INTEGER NOT NULL DEFAULT 0,
      refunded_funds INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES external_clients(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS client_deposits (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      funding_account_id TEXT NOT NULL,
      transaction_reference TEXT NOT NULL UNIQUE,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      payment_method TEXT NOT NULL DEFAULT 'PESAPAL',
      provider_reference TEXT,
      external_transaction_id TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      failure_reason TEXT,
      verified_at DATETIME,
      paid_at DATETIME,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES external_clients(id) ON DELETE CASCADE,
      FOREIGN KEY (funding_account_id) REFERENCES client_funding_accounts(id)
    );

    CREATE TABLE IF NOT EXISTS client_funding_transactions (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      funding_account_id TEXT NOT NULL,
      transaction_reference TEXT NOT NULL UNIQUE,
      transaction_type TEXT NOT NULL,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      balance_before INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'COMPLETED',
      provider_reference TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      actor_id TEXT,
      reason TEXT,
      metadata_json TEXT,
      verified_at DATETIME,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES external_clients(id) ON DELETE CASCADE,
      FOREIGN KEY (funding_account_id) REFERENCES client_funding_accounts(id)
    );

    CREATE TABLE IF NOT EXISTS task_approval_events (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      actor_id TEXT,
      actor_role TEXT,
      event_type TEXT NOT NULL,
      previous_status TEXT,
      new_status TEXT NOT NULL,
      notes TEXT,
      metadata_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS referral_profiles (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      owner_type TEXT NOT NULL,
      client_id TEXT,
      referral_code TEXT NOT NULL UNIQUE,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS referral_campaigns (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      currency TEXT NOT NULL DEFAULT 'USD',
      bonus_amount_usd_cents INTEGER,
      min_qualifying_task_reward_usd_cents INTEGER,
      min_qualifying_tasks INTEGER NOT NULL DEFAULT 1,
      max_total_bonuses INTEGER,
      max_bonuses_per_referrer INTEGER,
      require_verified_referrer INTEGER NOT NULL DEFAULT 1,
      require_referred_verified INTEGER NOT NULL DEFAULT 0,
      starts_at DATETIME,
      ends_at DATETIME,
      updated_by TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS referral_marketing_accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      total_allocated INTEGER NOT NULL DEFAULT 0,
      available_balance INTEGER NOT NULL DEFAULT 0,
      reserved_balance INTEGER NOT NULL DEFAULT 0,
      disbursed_balance INTEGER NOT NULL DEFAULT 0,
      updated_by TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS referral_marketing_transactions (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      transaction_reference TEXT NOT NULL UNIQUE,
      transaction_type TEXT NOT NULL,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      balance_before INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      referral_id TEXT,
      reward_id TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      actor_id TEXT,
      reason TEXT,
      metadata_json TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (account_id) REFERENCES referral_marketing_accounts(id)
    );

    CREATE TABLE IF NOT EXISTS referrals (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      referrer_user_id TEXT NOT NULL,
      referrer_type TEXT NOT NULL,
      referrer_client_id TEXT,
      referred_user_id TEXT NOT NULL UNIQUE,
      referred_type TEXT NOT NULL,
      referred_client_id TEXT,
      referral_code_used TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'REGISTERED',
      qualifying_tasks_completed INTEGER NOT NULL DEFAULT 0,
      qualifying_task_id TEXT,
      qualifying_submission_id TEXT,
      qualifying_reward_approval_id TEXT,
      qualifying_deposit_id TEXT,
      qualifying_task_approval_event_id TEXT,
      qualified_at DATETIME,
      currency TEXT NOT NULL DEFAULT 'USD',
      bonus_amount_usd_cents INTEGER,
      is_suspicious INTEGER NOT NULL DEFAULT 0,
      suspicion_reason TEXT,
      fraud_flag_id TEXT,
      ip_address TEXT,
      user_agent TEXT,
      device_fingerprint TEXT,
      normalized_email TEXT,
      normalized_phone TEXT,
      reviewed_by TEXT,
      reviewed_at DATETIME,
      review_notes TEXT,
      paid_by TEXT,
      paid_at DATETIME,
      payout_reference TEXT,
      payment_method TEXT,
      payment_date DATETIME,
      payment_notes TEXT,
      payment_confirmed INTEGER NOT NULL DEFAULT 0,
      payment_confirmed_at DATETIME,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (campaign_id) REFERENCES referral_campaigns(id),
      FOREIGN KEY (referrer_user_id) REFERENCES users(id),
      FOREIGN KEY (referred_user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS referral_rewards (
      id TEXT PRIMARY KEY,
      referral_id TEXT NOT NULL UNIQUE,
      campaign_id TEXT NOT NULL,
      marketing_account_id TEXT NOT NULL,
      referrer_user_id TEXT NOT NULL,
      referrer_type TEXT NOT NULL,
      referrer_client_id TEXT,
      referred_user_id TEXT NOT NULL,
      qualifying_submission_id TEXT,
      qualifying_task_id TEXT,
      qualifying_deposit_id TEXT,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
      reserve_tx_id TEXT,
      disburse_tx_id TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      approved_by TEXT,
      approved_at DATETIME,
      paid_by TEXT,
      paid_at DATETIME,
      payout_reference TEXT,
      payment_method TEXT,
      payment_date DATETIME,
      payment_notes TEXT,
      payment_confirmed INTEGER NOT NULL DEFAULT 0,
      payment_confirmed_at DATETIME,
      rejection_reason TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (referral_id) REFERENCES referrals(id) ON DELETE CASCADE,
      FOREIGN KEY (marketing_account_id) REFERENCES referral_marketing_accounts(id)
    );

    CREATE TABLE IF NOT EXISTS referral_events (
      id TEXT PRIMARY KEY,
      referral_id TEXT,
      actor_id TEXT,
      actor_role TEXT,
      event_type TEXT NOT NULL,
      previous_status TEXT,
      new_status TEXT,
      notes TEXT,
      metadata_json TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS referral_purchase_commissions (
      id TEXT PRIMARY KEY,
      payment_id TEXT NOT NULL UNIQUE,
      subscription_id TEXT NOT NULL,
      referral_id TEXT NOT NULL,
      referrer_user_id TEXT NOT NULL,
      referred_user_id TEXT NOT NULL,
      package_id TEXT NOT NULL,
      package_name TEXT NOT NULL,
      payment_amount INTEGER NOT NULL,
      payment_currency TEXT NOT NULL DEFAULT 'USD',
      commission_rate_bps INTEGER NOT NULL DEFAULT 1000,
      commission_amount INTEGER NOT NULL,
      commission_currency TEXT NOT NULL DEFAULT 'USD',
      status TEXT NOT NULL DEFAULT 'CREDITED',
      wallet_id TEXT,
      wallet_transaction_id TEXT,
      reversal_wallet_transaction_id TEXT,
      provider_reference TEXT,
      external_transaction_id TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      notes TEXT,
      reversal_reason TEXT,
      metadata_json TEXT,
      payment_confirmed_at DATETIME NOT NULL,
      credited_at DATETIME,
      reversed_at DATETIME,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (payment_id) REFERENCES membership_payments(id),
      FOREIGN KEY (subscription_id) REFERENCES subscriptions(id),
      FOREIGN KEY (referral_id) REFERENCES referrals(id),
      FOREIGN KEY (referrer_user_id) REFERENCES users(id),
      FOREIGN KEY (referred_user_id) REFERENCES users(id),
      FOREIGN KEY (wallet_id) REFERENCES wallets(id),
      FOREIGN KEY (wallet_transaction_id) REFERENCES wallet_transactions(id),
      FOREIGN KEY (reversal_wallet_transaction_id) REFERENCES wallet_transactions(id)
    );

    CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
    CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone_number);
    CREATE INDEX IF NOT EXISTS idx_session_token ON login_sessions(session_token);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_source_status ON tasks(funding_source_type, status);
    CREATE INDEX IF NOT EXISTS idx_tasks_client_status ON tasks(client_id, status);
    CREATE INDEX IF NOT EXISTS idx_tasks_approval_status ON tasks(approval_status, funding_status);
    CREATE INDEX IF NOT EXISTS idx_tae_task_created ON task_approval_events(task_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_task_assignments_user ON task_assignments(user_id, status);
    CREATE INDEX IF NOT EXISTS idx_wallet_tx_user ON wallet_transactions(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read);
    CREATE INDEX IF NOT EXISTS idx_ext_client_status ON external_clients(account_status, verification_status);
    CREATE INDEX IF NOT EXISTS idx_ext_client_email ON external_clients(email);
    CREATE INDEX IF NOT EXISTS idx_client_dep_client ON client_deposits(client_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_client_dep_provider_ref ON client_deposits(provider_reference);
    CREATE INDEX IF NOT EXISTS idx_cft_client_created ON client_funding_transactions(client_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_rp_code_active ON referral_profiles(referral_code, is_active);
    CREATE INDEX IF NOT EXISTS idx_ref_referrer_status ON referrals(referrer_user_id, status);
    CREATE INDEX IF NOT EXISTS idx_ref_status_suspicious ON referrals(status, is_suspicious);
    CREATE INDEX IF NOT EXISTS idx_ref_ip_created ON referrals(ip_address, created_at);
    CREATE INDEX IF NOT EXISTS idx_rmt_acc_created ON referral_marketing_transactions(account_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_rr_referrer_status ON referral_rewards(referrer_user_id, status);
    CREATE INDEX IF NOT EXISTS idx_re_referral_created ON referral_events(referral_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_rpc_referrer_created ON referral_purchase_commissions(referrer_user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_rpc_referred_created ON referral_purchase_commissions(referred_user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_rpc_status_created ON referral_purchase_commissions(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_rpc_referral_id ON referral_purchase_commissions(referral_id);
    CREATE INDEX IF NOT EXISTS idx_cft_fund_created ON company_fund_transactions(fund_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_cft_task ON company_fund_transactions(task_id);
    CREATE INDEX IF NOT EXISTS idx_cfe_fund_created ON company_fund_events(fund_id, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_referrals_payout_reference ON referrals(payout_reference);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_rr_payout_reference ON referral_rewards(payout_reference);
  `);

  // Idempotent Phase 2/3 dev SQLite upgrade for existing local dev .db files
  const userCols = await targetDb.queryAll<any>('PRAGMA table_info(users)');
  const userColNames = new Set(userCols.map((c: any) => c.name));
  if (!userColNames.has('google_sub')) {
    await targetDb.exec('ALTER TABLE users ADD COLUMN google_sub TEXT');
  }
  if (!userColNames.has('auth_provider')) {
    await targetDb.exec("ALTER TABLE users ADD COLUMN auth_provider TEXT NOT NULL DEFAULT 'LOCAL'");
  }
  await targetDb.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_users_google_sub ON users(google_sub)');

  const clientCols = await targetDb.queryAll<any>('PRAGMA table_info(external_clients)');
  const clientColNames = new Set(clientCols.map((c: any) => c.name));
  if (!clientColNames.has('client_type')) {
    await targetDb.exec("ALTER TABLE external_clients ADD COLUMN client_type TEXT NOT NULL DEFAULT 'BUSINESS'");
  }

  const taskCols = await targetDb.queryAll<any>('PRAGMA table_info(tasks)');
  const taskColNames = new Set(taskCols.map((c: any) => c.name));
  const fundingSourceCol = taskCols.find((c: any) => c.name === 'funding_source_id');
  if (fundingSourceCol && fundingSourceCol.notnull === 1) {
    await targetDb.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE tasks_phase2_tmp (
        id TEXT PRIMARY KEY,
        category_id TEXT NOT NULL,
        funding_source_type TEXT NOT NULL DEFAULT 'COMPANY',
        funding_source_id TEXT,
        client_id TEXT,
        funding_account_id TEXT,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        instructions TEXT NOT NULL,
        required_qualifications TEXT,
        country_eligibility TEXT NOT NULL DEFAULT 'Democratic Republic of the Congo',
        reward_amount INTEGER NOT NULL,
        currency TEXT DEFAULT 'USD',
        max_assignments INTEGER NOT NULL DEFAULT 50,
        total_budget INTEGER NOT NULL DEFAULT 0,
        funding_status TEXT NOT NULL DEFAULT 'UNFUNDED',
        approval_status TEXT NOT NULL DEFAULT 'DRAFT',
        active_assignments_count INTEGER DEFAULT 0,
        completed_assignments_count INTEGER DEFAULT 0,
        estimated_minutes INTEGER DEFAULT 20,
        deadline_hours INTEGER DEFAULT 48,
        submission_deadline DATETIME,
        evidence_requirements TEXT NOT NULL,
        attachments_json TEXT,
        status TEXT DEFAULT 'DRAFT',
        submitted_for_approval_at DATETIME,
        approved_by TEXT,
        approved_at DATETIME,
        rejected_by TEXT,
        rejected_at DATETIME,
        rejection_reason TEXT,
        review_notes TEXT,
        created_by TEXT NOT NULL,
        published_at DATETIME,
        cancelled_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (category_id) REFERENCES task_categories(id),
        FOREIGN KEY (funding_source_id) REFERENCES company_funds(id),
        FOREIGN KEY (created_by) REFERENCES users(id)
      );
      INSERT INTO tasks_phase2_tmp (
        id, category_id, funding_source_id, title, description, instructions, required_qualifications,
        reward_amount, currency, max_assignments, active_assignments_count, completed_assignments_count,
        estimated_minutes, deadline_hours, evidence_requirements, status, created_by, published_at, created_at, updated_at
      )
      SELECT
        id, category_id, funding_source_id, title, description, instructions, required_qualifications,
        reward_amount, currency, max_assignments, active_assignments_count, completed_assignments_count,
        estimated_minutes, deadline_hours, evidence_requirements, status, created_by, published_at, created_at, updated_at
      FROM tasks;
      DROP TABLE tasks;
      ALTER TABLE tasks_phase2_tmp RENAME TO tasks;
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS idx_tasks_source_status ON tasks(funding_source_type, status);
      CREATE INDEX IF NOT EXISTS idx_tasks_client_status ON tasks(client_id, status);
      CREATE INDEX IF NOT EXISTS idx_tasks_approval_status ON tasks(approval_status, funding_status);
      PRAGMA foreign_keys = ON;
    `);
  } else {
    const missingTaskAlters: Array<[string, string]> = [
      ['funding_source_type', "ALTER TABLE tasks ADD COLUMN funding_source_type TEXT NOT NULL DEFAULT 'COMPANY'"],
      ['client_id', 'ALTER TABLE tasks ADD COLUMN client_id TEXT'],
      ['funding_account_id', 'ALTER TABLE tasks ADD COLUMN funding_account_id TEXT'],
      ['country_eligibility', "ALTER TABLE tasks ADD COLUMN country_eligibility TEXT NOT NULL DEFAULT 'Democratic Republic of the Congo'"],
      ['total_budget', 'ALTER TABLE tasks ADD COLUMN total_budget INTEGER NOT NULL DEFAULT 0'],
      ['funding_status', "ALTER TABLE tasks ADD COLUMN funding_status TEXT NOT NULL DEFAULT 'UNFUNDED'"],
      ['approval_status', "ALTER TABLE tasks ADD COLUMN approval_status TEXT NOT NULL DEFAULT 'DRAFT'"],
      ['submission_deadline', 'ALTER TABLE tasks ADD COLUMN submission_deadline DATETIME'],
      ['attachments_json', 'ALTER TABLE tasks ADD COLUMN attachments_json TEXT'],
      ['submitted_for_approval_at', 'ALTER TABLE tasks ADD COLUMN submitted_for_approval_at DATETIME'],
      ['approved_by', 'ALTER TABLE tasks ADD COLUMN approved_by TEXT'],
      ['approved_at', 'ALTER TABLE tasks ADD COLUMN approved_at DATETIME'],
      ['rejected_by', 'ALTER TABLE tasks ADD COLUMN rejected_by TEXT'],
      ['rejected_at', 'ALTER TABLE tasks ADD COLUMN rejected_at DATETIME'],
      ['rejection_reason', 'ALTER TABLE tasks ADD COLUMN rejection_reason TEXT'],
      ['review_notes', 'ALTER TABLE tasks ADD COLUMN review_notes TEXT'],
      ['cancelled_at', 'ALTER TABLE tasks ADD COLUMN cancelled_at DATETIME'],
      ['is_demo', 'ALTER TABLE tasks ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0'],
      ['is_demo_enabled', 'ALTER TABLE tasks ADD COLUMN is_demo_enabled INTEGER NOT NULL DEFAULT 1'],
      ['demo_client_name', 'ALTER TABLE tasks ADD COLUMN demo_client_name TEXT'],
      ['market_country', "ALTER TABLE tasks ADD COLUMN market_country TEXT NOT NULL DEFAULT 'CD'"],
      ['location_city', "ALTER TABLE tasks ADD COLUMN location_city TEXT DEFAULT 'Kinshasa'"],
      ['work_mode', "ALTER TABLE tasks ADD COLUMN work_mode TEXT NOT NULL DEFAULT 'FIELD'"],
      ['difficulty', "ALTER TABLE tasks ADD COLUMN difficulty TEXT NOT NULL DEFAULT 'MEDIUM'"],
      ['deliverable_summary', 'ALTER TABLE tasks ADD COLUMN deliverable_summary TEXT'],
      ['submission_format', 'ALTER TABLE tasks ADD COLUMN submission_format TEXT'],
      ['review_criteria', 'ALTER TABLE tasks ADD COLUMN review_criteria TEXT'],
      ['expires_at', 'ALTER TABLE tasks ADD COLUMN expires_at DATETIME'],
    ];
    for (const [col, sql] of missingTaskAlters) {
      if (!taskColNames.has(col)) await targetDb.exec(sql);
    }
  }

  const budgetCols = await targetDb.queryAll<any>('PRAGMA table_info(task_budgets)');
  const budgetColNames = new Set(budgetCols.map((c: any) => c.name));
  const missingBudgetAlters: Array<[string, string]> = [
    ['funding_source_type', "ALTER TABLE task_budgets ADD COLUMN funding_source_type TEXT NOT NULL DEFAULT 'COMPANY'"],
    ['client_id', 'ALTER TABLE task_budgets ADD COLUMN client_id TEXT'],
    ['funding_account_id', 'ALTER TABLE task_budgets ADD COLUMN funding_account_id TEXT'],
    ['reserved_amount', 'ALTER TABLE task_budgets ADD COLUMN reserved_amount INTEGER NOT NULL DEFAULT 0'],
    ['released_amount', 'ALTER TABLE task_budgets ADD COLUMN released_amount INTEGER NOT NULL DEFAULT 0'],
    ['refunded_amount', 'ALTER TABLE task_budgets ADD COLUMN refunded_amount INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [col, sql] of missingBudgetAlters) {
    if (!budgetColNames.has(col)) await targetDb.exec(sql);
  }

  const rapCols = await targetDb.queryAll<any>('PRAGMA table_info(reward_approvals)');
  const rapColNames = new Set(rapCols.map((c: any) => c.name));
  if (!rapColNames.has('funding_source_type')) {
    await targetDb.exec("ALTER TABLE reward_approvals ADD COLUMN funding_source_type TEXT NOT NULL DEFAULT 'COMPANY'");
  }
  if (!rapColNames.has('client_id')) {
    await targetDb.exec('ALTER TABLE reward_approvals ADD COLUMN client_id TEXT');
  }

  const refCols = await targetDb.queryAll<any>('PRAGMA table_info(referrals)');
  const refColNames = new Set(refCols.map((c: any) => c.name));
  const missingRefAlters: Array<[string, string]> = [
    ['qualifying_deposit_id', 'ALTER TABLE referrals ADD COLUMN qualifying_deposit_id TEXT'],
    ['qualifying_task_approval_event_id', 'ALTER TABLE referrals ADD COLUMN qualifying_task_approval_event_id TEXT'],
    ['payment_method', 'ALTER TABLE referrals ADD COLUMN payment_method TEXT'],
    ['payment_date', 'ALTER TABLE referrals ADD COLUMN payment_date DATETIME'],
    ['payment_notes', 'ALTER TABLE referrals ADD COLUMN payment_notes TEXT'],
    ['payment_confirmed', 'ALTER TABLE referrals ADD COLUMN payment_confirmed INTEGER NOT NULL DEFAULT 0'],
    ['payment_confirmed_at', 'ALTER TABLE referrals ADD COLUMN payment_confirmed_at DATETIME'],
  ];
  for (const [col, sql] of missingRefAlters) {
    if (!refColNames.has(col)) await targetDb.exec(sql);
  }
  await targetDb.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_referrals_payout_reference ON referrals(payout_reference)');

  const rrCols = await targetDb.queryAll<any>('PRAGMA table_info(referral_rewards)');
  const rrColNames = new Set(rrCols.map((c: any) => c.name));
  const missingRrAlters: Array<[string, string]> = [
    ['qualifying_task_id', 'ALTER TABLE referral_rewards ADD COLUMN qualifying_task_id TEXT'],
    ['qualifying_deposit_id', 'ALTER TABLE referral_rewards ADD COLUMN qualifying_deposit_id TEXT'],
    ['payment_method', 'ALTER TABLE referral_rewards ADD COLUMN payment_method TEXT'],
    ['payment_date', 'ALTER TABLE referral_rewards ADD COLUMN payment_date DATETIME'],
    ['payment_notes', 'ALTER TABLE referral_rewards ADD COLUMN payment_notes TEXT'],
    ['payment_confirmed', 'ALTER TABLE referral_rewards ADD COLUMN payment_confirmed INTEGER NOT NULL DEFAULT 0'],
    ['payment_confirmed_at', 'ALTER TABLE referral_rewards ADD COLUMN payment_confirmed_at DATETIME'],
  ];
  for (const [col, sql] of missingRrAlters) {
    if (!rrColNames.has(col)) await targetDb.exec(sql);
  }
  await targetDb.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_rr_payout_reference ON referral_rewards(payout_reference)');

  // Idempotent Wallet & Financial Control v7 SQLite upgrades for existing local .db files
  const walletCols = await targetDb.queryAll<any>('PRAGMA table_info(wallets)');
  const walletColNames = new Set(walletCols.map((c: any) => c.name));
  const missingWalletAlters: Array<[string, string]> = [
    ['status', "ALTER TABLE wallets ADD COLUMN status TEXT NOT NULL DEFAULT 'ACTIVE'"],
    ['promotional_balance', 'ALTER TABLE wallets ADD COLUMN promotional_balance INTEGER NOT NULL DEFAULT 0'],
    ['freeze_reason', 'ALTER TABLE wallets ADD COLUMN freeze_reason TEXT'],
    ['frozen_by', 'ALTER TABLE wallets ADD COLUMN frozen_by TEXT'],
    ['frozen_at', 'ALTER TABLE wallets ADD COLUMN frozen_at DATETIME'],
    ['unfrozen_by', 'ALTER TABLE wallets ADD COLUMN unfrozen_by TEXT'],
    ['unfrozen_at', 'ALTER TABLE wallets ADD COLUMN unfrozen_at DATETIME'],
    ['updated_by', 'ALTER TABLE wallets ADD COLUMN updated_by TEXT'],
  ];
  for (const [col, sql] of missingWalletAlters) {
    if (!walletColNames.has(col)) await targetDb.exec(sql);
  }

  const wtxCols = await targetDb.queryAll<any>('PRAGMA table_info(wallet_transactions)');
  const wtxColNames = new Set(wtxCols.map((c: any) => c.name));
  const missingWtxAlters: Array<[string, string]> = [
    ['transaction_reference', 'ALTER TABLE wallet_transactions ADD COLUMN transaction_reference TEXT'],
    ['transaction_category', 'ALTER TABLE wallet_transactions ADD COLUMN transaction_category TEXT'],
    ['direction', "ALTER TABLE wallet_transactions ADD COLUMN direction TEXT NOT NULL DEFAULT 'CREDIT'"],
    ['status', "ALTER TABLE wallet_transactions ADD COLUMN status TEXT NOT NULL DEFAULT 'COMPLETED'"],
    ['funding_source_type', 'ALTER TABLE wallet_transactions ADD COLUMN funding_source_type TEXT'],
    ['funding_classification', 'ALTER TABLE wallet_transactions ADD COLUMN funding_classification TEXT'],
    ['is_withdrawable', 'ALTER TABLE wallet_transactions ADD COLUMN is_withdrawable INTEGER NOT NULL DEFAULT 1'],
    ['actor_id', 'ALTER TABLE wallet_transactions ADD COLUMN actor_id TEXT'],
    ['reason', 'ALTER TABLE wallet_transactions ADD COLUMN reason TEXT'],
    ['external_reference', 'ALTER TABLE wallet_transactions ADD COLUMN external_reference TEXT'],
    ['reversed_transaction_id', 'ALTER TABLE wallet_transactions ADD COLUMN reversed_transaction_id TEXT'],
    ['metadata_json', 'ALTER TABLE wallet_transactions ADD COLUMN metadata_json TEXT'],
  ];
  for (const [col, sql] of missingWtxAlters) {
    if (!wtxColNames.has(col)) await targetDb.exec(sql);
  }

  await targetDb.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_wallet_tx_reference ON wallet_transactions(transaction_reference);
    CREATE INDEX IF NOT EXISTS idx_wallet_tx_type_status ON wallet_transactions(user_id, transaction_type, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_wallet_tx_reversed ON wallet_transactions(reversed_transaction_id);
    CREATE INDEX IF NOT EXISTS idx_wfh_wallet_created ON wallet_freeze_history(wallet_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_war_status_created ON wallet_adjustment_requests(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_wwr_user_status ON wallet_withdrawal_requests(user_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_ws_user_created ON wallet_statements(user_id, created_at);
  `);

  // Idempotent v8 withdrawal settlement & audit columns for pre-existing local SQLite .db files
  const wdrCols = await targetDb.queryAll<any>('PRAGMA table_info(wallet_withdrawal_requests)');
  const wdrColNames = new Set(wdrCols.map((c: any) => c.name));
  const missingWdrAlters: Array<[string, string]> = [
    ['payout_channel', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN payout_channel TEXT'],
    ['external_reference', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN external_reference TEXT'],
    ['evidence_reference', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN evidence_reference TEXT'],
    ['evidence_notes', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN evidence_notes TEXT'],
    ['approved_by', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN approved_by TEXT'],
    ['approved_at', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN approved_at DATETIME'],
    ['processed_by', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN processed_by TEXT'],
    ['processed_at', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN processed_at DATETIME'],
    ['verified_by', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN verified_by TEXT'],
    ['verified_at', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN verified_at DATETIME'],
    ['verification_notes', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN verification_notes TEXT'],
    ['reconciled_by', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reconciled_by TEXT'],
    ['reconciled_at', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reconciled_at DATETIME'],
    ['reconciliation_notes', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reconciliation_notes TEXT'],
    ['rejected_by', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN rejected_by TEXT'],
    ['rejected_at', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN rejected_at DATETIME'],
    ['failed_by', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN failed_by TEXT'],
    ['failed_at', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN failed_at DATETIME'],
  ];
  for (const [col, sql] of missingWdrAlters) {
    if (!wdrColNames.has(col)) await targetDb.exec(sql);
  }

  await targetDb.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_wwr_external_ref ON wallet_withdrawal_requests(external_reference);
    CREATE INDEX IF NOT EXISTS idx_wwr_status_updated ON wallet_withdrawal_requests(status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_wwe_withdrawal_created ON wallet_withdrawal_events(withdrawal_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_wwe_user_created ON wallet_withdrawal_events(user_id, created_at);
    INSERT OR IGNORE INTO system_settings (setting_key, setting_value, value_type, category, description)
    VALUES ('WALLET_WITHDRAWAL_REQUIRES_DUAL_CONTROL', 'true', 'BOOLEAN', 'FINANCE', 'Require an independent secondary finance administrator to verify external settlement proof before completing withdrawals');
  `);

  await targetDb.exec(`
    UPDATE wallet_transactions
    SET
      transaction_reference = COALESCE(transaction_reference, 'WTX-' || UPPER(REPLACE(id, '_', ''))),
      transaction_category = COALESCE(
        transaction_category,
        CASE
          WHEN transaction_type IN ('TASK_EARNING_PENDING', 'TASK_EARNING_APPROVED', 'TASK_EARNING_REJECTED') THEN 'TASK_REWARD'
          WHEN transaction_type IN ('PAYOUT_RESERVED', 'PAYOUT_DISBURSED', 'PAYOUT_FAILED_RELEASE') THEN 'WITHDRAWAL_PAYOUT'
          WHEN transaction_type = 'CORRECTION_ADJUSTMENT' THEN 'ADMIN_ADJUSTMENT'
          ELSE 'OTHER'
        END
      ),
      direction = CASE
        WHEN balance_after > balance_before THEN 'CREDIT'
        WHEN balance_after < balance_before THEN 'DEBIT'
        ELSE 'NEUTRAL'
      END,
      status = CASE
        WHEN transaction_type = 'TASK_EARNING_PENDING' THEN 'PENDING'
        WHEN transaction_type = 'TASK_EARNING_REJECTED' THEN 'FAILED'
        ELSE 'COMPLETED'
      END
    WHERE transaction_category IS NULL OR transaction_reference IS NULL;
  `);

  // Idempotent v11 company_funds governance columns for pre-existing local SQLite .db files
  const cfCols = await targetDb.queryAll<any>('PRAGMA table_info(company_funds)');
  const cfColNames = new Set(cfCols.map((c: any) => c.name));
  const missingCfAlters: Array<[string, string]> = [
    ['fund_reference', 'ALTER TABLE company_funds ADD COLUMN fund_reference TEXT'],
    ['reserved_amount', 'ALTER TABLE company_funds ADD COLUMN reserved_amount INTEGER NOT NULL DEFAULT 0'],
    ['spent_amount', 'ALTER TABLE company_funds ADD COLUMN spent_amount INTEGER NOT NULL DEFAULT 0'],
    ['released_amount', 'ALTER TABLE company_funds ADD COLUMN released_amount INTEGER NOT NULL DEFAULT 0'],
    ['adjusted_amount', 'ALTER TABLE company_funds ADD COLUMN adjusted_amount INTEGER NOT NULL DEFAULT 0'],
    ['status', "ALTER TABLE company_funds ADD COLUMN status TEXT NOT NULL DEFAULT 'DRAFT'"],
    ['funding_purpose', 'ALTER TABLE company_funds ADD COLUMN funding_purpose TEXT'],
    ['actual_funding_date', 'ALTER TABLE company_funds ADD COLUMN actual_funding_date TEXT'],
    ['evidence_reference', 'ALTER TABLE company_funds ADD COLUMN evidence_reference TEXT'],
    ['evidence_notes', 'ALTER TABLE company_funds ADD COLUMN evidence_notes TEXT'],
    ['created_by', 'ALTER TABLE company_funds ADD COLUMN created_by TEXT'],
    ['submitted_by', 'ALTER TABLE company_funds ADD COLUMN submitted_by TEXT'],
    ['submitted_at', 'ALTER TABLE company_funds ADD COLUMN submitted_at DATETIME'],
    ['verified_by', 'ALTER TABLE company_funds ADD COLUMN verified_by TEXT'],
    ['verified_at', 'ALTER TABLE company_funds ADD COLUMN verified_at DATETIME'],
    ['verification_notes', 'ALTER TABLE company_funds ADD COLUMN verification_notes TEXT'],
    ['approved_by', 'ALTER TABLE company_funds ADD COLUMN approved_by TEXT'],
    ['approved_at', 'ALTER TABLE company_funds ADD COLUMN approved_at DATETIME'],
    ['approval_notes', 'ALTER TABLE company_funds ADD COLUMN approval_notes TEXT'],
    ['rejected_by', 'ALTER TABLE company_funds ADD COLUMN rejected_by TEXT'],
    ['rejected_at', 'ALTER TABLE company_funds ADD COLUMN rejected_at DATETIME'],
    ['rejection_reason', 'ALTER TABLE company_funds ADD COLUMN rejection_reason TEXT'],
    ['suspended_by', 'ALTER TABLE company_funds ADD COLUMN suspended_by TEXT'],
    ['suspended_at', 'ALTER TABLE company_funds ADD COLUMN suspended_at DATETIME'],
    ['suspension_reason', 'ALTER TABLE company_funds ADD COLUMN suspension_reason TEXT'],
    ['closed_by', 'ALTER TABLE company_funds ADD COLUMN closed_by TEXT'],
    ['closed_at', 'ALTER TABLE company_funds ADD COLUMN closed_at DATETIME'],
    ['closure_reason', 'ALTER TABLE company_funds ADD COLUMN closure_reason TEXT'],
    ['updated_by', 'ALTER TABLE company_funds ADD COLUMN updated_by TEXT'],
  ];
  for (const [col, sql] of missingCfAlters) {
    if (!cfColNames.has(col)) await targetDb.exec(sql);
  }
  await targetDb.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_cf_fund_reference ON company_funds(fund_reference);
    CREATE INDEX IF NOT EXISTS idx_cf_status_remaining ON company_funds(status, remaining_amount);
    CREATE INDEX IF NOT EXISTS idx_cf_created_at ON company_funds(created_at);
    UPDATE company_funds
    SET fund_reference = 'CF-' || UPPER(SUBSTR(REPLACE(id, '_', ''), 1, 16))
    WHERE fund_reference IS NULL;
  `);

  // Idempotent v12 DRC localization & demo marketplace upgrades for pre-existing local SQLite .db files
  const taCols = await targetDb.queryAll<any>('PRAGMA table_info(task_assignments)');
  const taColNames = new Set(taCols.map((c: any) => c.name));
  if (!taColNames.has('is_demo')) {
    await targetDb.exec('ALTER TABLE task_assignments ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0');
  }
  if (!taColNames.has('demo_reward_simulated')) {
    await targetDb.exec('ALTER TABLE task_assignments ADD COLUMN demo_reward_simulated INTEGER NOT NULL DEFAULT 0');
  }
  if (!taColNames.has('cancelled_at')) {
    await targetDb.exec('ALTER TABLE task_assignments ADD COLUMN cancelled_at DATETIME');
  }

  const tsCols = await targetDb.queryAll<any>('PRAGMA table_info(task_submissions)');
  const tsColNames = new Set(tsCols.map((c: any) => c.name));
  if (!tsColNames.has('is_demo')) {
    await targetDb.exec('ALTER TABLE task_submissions ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0');
  }
  if (!tsColNames.has('demo_reward_simulated')) {
    await targetDb.exec('ALTER TABLE task_submissions ADD COLUMN demo_reward_simulated INTEGER NOT NULL DEFAULT 0');
  }
  if (!tsColNames.has('reviewed_at')) {
    await targetDb.exec('ALTER TABLE task_submissions ADD COLUMN reviewed_at DATETIME');
  }
  if (!tsColNames.has('reviewed_by')) {
    await targetDb.exec('ALTER TABLE task_submissions ADD COLUMN reviewed_by TEXT');
  }
  if (!tsColNames.has('review_feedback')) {
    await targetDb.exec('ALTER TABLE task_submissions ADD COLUMN review_feedback TEXT');
  }

  await targetDb.exec(`
    CREATE INDEX IF NOT EXISTS idx_tasks_demo_status ON tasks(is_demo, is_demo_enabled, status, category_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_market_filters ON tasks(market_country, work_mode, difficulty);
    CREATE INDEX IF NOT EXISTS idx_task_assignments_demo_user ON task_assignments(is_demo, user_id, status);
    CREATE INDEX IF NOT EXISTS idx_task_submissions_demo_status ON task_submissions(is_demo, status, user_id);
    INSERT OR IGNORE INTO system_settings (setting_key, setting_value, value_type, category, description)
    VALUES
      ('MARKET_COUNTRY', 'CD', 'STRING', 'LOCALIZATION', 'Primary country code (Democratic Republic of the Congo)'),
      ('LAUNCH_CITY', 'Kinshasa', 'STRING', 'LOCALIZATION', 'Primary metropolitan hub'),
      ('TIMEZONE', 'Africa/Kinshasa', 'STRING', 'LOCALIZATION', 'Operational display timezone'),
      ('DEFAULT_LANGUAGE', 'fr', 'STRING', 'LOCALIZATION', 'Default interface language (French with Lingala and English switchers)'),
      ('PESAPAL_LIVE_USD_VERIFIED', 'false', 'BOOLEAN', 'PAYMENTS', 'Explicit verification flag set true only after live USD Pesapal production transactions and settlements are verified'),
      ('MINIMUM_PAYOUT_USD_CENTS', '1000', 'INT', 'FINANCE', 'Minimum audited USD withdrawal threshold in cents ($10.00 USD)'),
      ('WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS', '5000', 'INT', 'FINANCE', 'Dual-approval threshold for USD wallet debits and reversals in cents ($50.00 USD)');
  `);

  // Idempotent V13 DRC Launch Data Population, Kinshasa Business Directory & Isolated Demo Financial Ledger
  if (!userColNames.has('is_demo')) {
    await targetDb.exec('ALTER TABLE users ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0');
  }
  await targetDb.exec('CREATE INDEX IF NOT EXISTS idx_users_is_demo ON users(is_demo, status)');

  const upCols = await targetDb.queryAll<any>('PRAGMA table_info(user_profiles)');
  const upColNames = new Set(upCols.map((c: any) => c.name));
  const missingUpAlters: Array<[string, string]> = [
    ['is_demo', 'ALTER TABLE user_profiles ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0'],
    ['skills_json', 'ALTER TABLE user_profiles ADD COLUMN skills_json TEXT'],
    ['languages_json', 'ALTER TABLE user_profiles ADD COLUMN languages_json TEXT'],
    ['experience_level', 'ALTER TABLE user_profiles ADD COLUMN experience_level TEXT'],
    ['experience_summary', 'ALTER TABLE user_profiles ADD COLUMN experience_summary TEXT'],
    ['task_interests_json', 'ALTER TABLE user_profiles ADD COLUMN task_interests_json TEXT'],
    ['membership_tier_label', 'ALTER TABLE user_profiles ADD COLUMN membership_tier_label TEXT'],
  ];
  for (const [col, sql] of missingUpAlters) {
    if (!upColNames.has(col)) await targetDb.exec(sql);
  }

  const ecColsV13 = await targetDb.queryAll<any>('PRAGMA table_info(external_clients)');
  const ecColNamesV13 = new Set(ecColsV13.map((c: any) => c.name));
  if (!ecColNamesV13.has('is_demo')) {
    await targetDb.exec('ALTER TABLE external_clients ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0');
  }
  if (!ecColNamesV13.has('location_city')) {
    await targetDb.exec("ALTER TABLE external_clients ADD COLUMN location_city TEXT DEFAULT 'Kinshasa'");
  }

  await targetDb.exec(`
    CREATE INDEX IF NOT EXISTS idx_ext_clients_demo ON external_clients(is_demo, account_status, verification_status);
    CREATE INDEX IF NOT EXISTS idx_tasks_cat_demo_status ON tasks(category_id, is_demo, is_demo_enabled, status);

    CREATE TABLE IF NOT EXISTS business_directory (
      id TEXT PRIMARY KEY,
      business_name TEXT NOT NULL,
      category_code TEXT NOT NULL,
      record_type TEXT NOT NULL DEFAULT 'UNVERIFIED_PROSPECT',
      verification_status TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
      location_city TEXT NOT NULL DEFAULT 'Kinshasa',
      location_commune TEXT,
      public_address TEXT,
      website_url TEXT,
      public_phone TEXT,
      public_email TEXT,
      description TEXT,
      source_url TEXT,
      last_checked_at DATETIME,
      notes TEXT,
      import_batch_id TEXT,
      reviewed_by TEXT,
      reviewed_at DATETIME,
      is_demo INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_bd_category_status ON business_directory(category_code, verification_status);
    CREATE INDEX IF NOT EXISTS idx_bd_type_status ON business_directory(record_type, verification_status, is_demo);
    CREATE INDEX IF NOT EXISTS idx_bd_commune ON business_directory(location_commune);

    CREATE TABLE IF NOT EXISTS business_directory_import_batches (
      id TEXT PRIMARY KEY,
      imported_by TEXT NOT NULL,
      source_label TEXT NOT NULL,
      total_rows INTEGER NOT NULL DEFAULT 0,
      queued_rows INTEGER NOT NULL DEFAULT 0,
      rejected_rows INTEGER NOT NULL DEFAULT 0,
      duplicate_rows INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'COMPLETED',
      validation_report_json TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS business_directory_events (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL,
      actor_id TEXT,
      event_type TEXT NOT NULL,
      previous_status TEXT,
      new_status TEXT NOT NULL,
      notes TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (business_id) REFERENCES business_directory(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_bde_business_created ON business_directory_events(business_id, created_at);

    CREATE TABLE IF NOT EXISTS demo_wallets (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      currency TEXT NOT NULL DEFAULT 'USD',
      simulated_available_balance INTEGER NOT NULL DEFAULT 0,
      simulated_pending_balance INTEGER NOT NULL DEFAULT 0,
      simulated_approved_balance INTEGER NOT NULL DEFAULT 0,
      simulated_reserved_withdrawal INTEGER NOT NULL DEFAULT 0,
      simulated_total_paid INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS demo_company_funds (
      id TEXT PRIMARY KEY,
      fund_reference TEXT NOT NULL UNIQUE,
      source_name TEXT NOT NULL,
      allocated_amount INTEGER NOT NULL DEFAULT 0,
      remaining_amount INTEGER NOT NULL DEFAULT 0,
      reserved_amount INTEGER NOT NULL DEFAULT 0,
      spent_amount INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'USD',
      status TEXT NOT NULL DEFAULT 'ACTIVE_DEMO',
      notes TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS demo_client_funding_accounts (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL UNIQUE,
      business_name TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      simulated_deposits INTEGER NOT NULL DEFAULT 0,
      available_balance INTEGER NOT NULL DEFAULT 0,
      reserved_budget INTEGER NOT NULL DEFAULT 0,
      spent_budget INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES external_clients(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS demo_withdrawals (
      id TEXT PRIMARY KEY,
      reference TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      channel TEXT NOT NULL DEFAULT 'DEMO_MOBILE_MONEY_SIMULATOR',
      destination_label TEXT,
      status TEXT NOT NULL DEFAULT 'SIMULATED_NON_PAYABLE',
      note TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_dwdr_user_created ON demo_withdrawals(user_id, created_at);

    CREATE TABLE IF NOT EXISTS demo_referrals (
      id TEXT PRIMARY KEY,
      referrer_user_id TEXT NOT NULL,
      referred_user_id TEXT NOT NULL UNIQUE,
      referral_code TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'DEMO_CREDITED',
      simulated_bonus_cdf INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (referrer_user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (referred_user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_dref_referrer ON demo_referrals(referrer_user_id, status);

    CREATE TABLE IF NOT EXISTS demo_ledger_transactions (
      id TEXT PRIMARY KEY,
      reference TEXT NOT NULL UNIQUE,
      account_scope TEXT NOT NULL,
      user_id TEXT,
      client_id TEXT,
      fund_id TEXT,
      tx_type TEXT NOT NULL,
      direction TEXT NOT NULL DEFAULT 'CREDIT',
      amount INTEGER NOT NULL,
      balance_before INTEGER NOT NULL DEFAULT 0,
      balance_after INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'USD',
      description TEXT NOT NULL,
      reference_id TEXT,
      is_demo INTEGER NOT NULL DEFAULT 1,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_dlt_scope_created ON demo_ledger_transactions(account_scope, created_at);
    CREATE INDEX IF NOT EXISTS idx_dlt_user_created ON demo_ledger_transactions(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_dlt_client_created ON demo_ledger_transactions(client_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_dlt_fund_created ON demo_ledger_transactions(fund_id, created_at);

    CREATE TABLE IF NOT EXISTS demo_seed_runs (
      id TEXT PRIMARY KEY,
      seed_version TEXT NOT NULL,
      action TEXT NOT NULL,
      summary_json TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Idempotent V14 Security, Credential Rotation, Demo Admin RBAC Separation & Directory Evidence Governance
  const v14UserCols = await targetDb.queryAll<any>('PRAGMA table_info(users)');
  const v14UserColNames = new Set(v14UserCols.map((c: any) => c.name));
  if (!v14UserColNames.has('must_rotate_password')) {
    await targetDb.exec('ALTER TABLE users ADD COLUMN must_rotate_password INTEGER NOT NULL DEFAULT 0');
  }
  if (!v14UserColNames.has('password_rotated_at')) {
    await targetDb.exec('ALTER TABLE users ADD COLUMN password_rotated_at DATETIME');
  }

  const bdCols = await targetDb.queryAll<any>('PRAGMA table_info(business_directory)');
  const bdColNames = new Set(bdCols.map((c: any) => c.name));
  if (!bdColNames.has('evidence_type')) {
    await targetDb.exec('ALTER TABLE business_directory ADD COLUMN evidence_type TEXT');
  }
  if (!bdColNames.has('verification_notes')) {
    await targetDb.exec('ALTER TABLE business_directory ADD COLUMN verification_notes TEXT');
  }
  if (!bdColNames.has('next_review_at')) {
    await targetDb.exec('ALTER TABLE business_directory ADD COLUMN next_review_at DATETIME');
  }

  const bdeCols = await targetDb.queryAll<any>('PRAGMA table_info(business_directory_events)');
  const bdeColNames = new Set(bdeCols.map((c: any) => c.name));
  if (!bdeColNames.has('evidence_type')) {
    await targetDb.exec('ALTER TABLE business_directory_events ADD COLUMN evidence_type TEXT');
  }
  if (!bdeColNames.has('source_url')) {
    await targetDb.exec('ALTER TABLE business_directory_events ADD COLUMN source_url TEXT');
  }

  await targetDb.exec(`
    DELETE FROM user_roles
    WHERE user_id IN (SELECT id FROM users WHERE is_demo = 1)
      AND role_id IN ('ROLE_SUPER_ADMIN', 'ROLE_FINANCE_ADMIN');

    UPDATE business_directory
    SET
      record_type = 'VERIFIED_PUBLIC_INSTITUTION',
      evidence_type = COALESCE(NULLIF(TRIM(evidence_type), ''), 'OFFICIAL_PUBLIC_INSTITUTION_SITE'),
      verification_notes = COALESCE(
        NULLIF(TRIM(verification_notes), ''),
        'Reclassified as verified public institution from official public institutional portal; does not represent an AURUM commercial client.'
      )
    WHERE id IN ('bd_pub_bcc_kin', 'bd_pub_unikin_lemba', 'bd_pub_anapi_gombe', 'bd_pub_snel_gombe');

    UPDATE business_directory
    SET
      evidence_type = COALESCE(NULLIF(TRIM(evidence_type), ''), 'OFFICIAL_CHAMBER_REGISTRY'),
      verification_notes = COALESCE(
        NULLIF(TRIM(verification_notes), ''),
        'Verified from official Federation des Entreprises du Congo public portal; does not represent an AURUM commercial client.'
      )
    WHERE id = 'bd_pub_fec_gombe';

    UPDATE business_directory
    SET
      record_type = 'UNVERIFIED_PROSPECT',
      verification_status = 'PENDING_REVIEW'
    WHERE is_demo = 0
      AND verification_status = 'VERIFIED'
      AND (
        source_url IS NULL
        OR TRIM(source_url) = ''
        OR evidence_type IS NULL
        OR TRIM(evidence_type) = ''
        OR evidence_type = 'WEBSITE_URL'
      );

    UPDATE system_settings
    SET setting_value = 'USD'
    WHERE setting_key = 'DEFAULT_CURRENCY' AND setting_value != 'USD';
  `);

  // Idempotent V15 Currency-Safe CDF Package Pricing & Wallet Membership Checkout Linkage
  const mpPlanCols = await targetDb.queryAll<any>('PRAGMA table_info(membership_plans)');
  const mpPlanColNames = new Set(mpPlanCols.map((c: any) => c.name));
  if (!mpPlanColNames.has('price_cdf')) {
    await targetDb.exec('ALTER TABLE membership_plans ADD COLUMN price_cdf INTEGER DEFAULT NULL');
  }

  const mpPayCols = await targetDb.queryAll<any>('PRAGMA table_info(membership_payments)');
  const mpPayColNames = new Set(mpPayCols.map((c: any) => c.name));
  if (!mpPayColNames.has('wallet_id')) {
    await targetDb.exec('ALTER TABLE membership_payments ADD COLUMN wallet_id TEXT');
  }
  if (!mpPayColNames.has('wallet_transaction_id')) {
    await targetDb.exec('ALTER TABLE membership_payments ADD COLUMN wallet_transaction_id TEXT');
  }
  if (!mpPayColNames.has('idempotency_key')) {
    await targetDb.exec('ALTER TABLE membership_payments ADD COLUMN idempotency_key TEXT');
  }

  await targetDb.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_mp_idempotency_key ON membership_payments(idempotency_key);
    CREATE INDEX IF NOT EXISTS idx_mp_wallet_tx ON membership_payments(wallet_transaction_id);
    CREATE INDEX IF NOT EXISTS idx_mp_wallet_id ON membership_payments(wallet_id);
  `);

  // Idempotent V16 Database-Driven RBAC, Individual Permission Overrides & Admin Audit Logs
  const roleCols = await targetDb.queryAll<any>('PRAGMA table_info(roles)');
  const roleColNames = new Set(roleCols.map((c: any) => c.name));
  if (!roleColNames.has('role_code')) {
    await targetDb.exec('ALTER TABLE roles ADD COLUMN role_code TEXT');
  }
  if (!roleColNames.has('role_name')) {
    await targetDb.exec('ALTER TABLE roles ADD COLUMN role_name TEXT');
  }
  if (!roleColNames.has('is_system_role')) {
    await targetDb.exec('ALTER TABLE roles ADD COLUMN is_system_role INTEGER NOT NULL DEFAULT 0');
  }
  if (!roleColNames.has('is_active')) {
    await targetDb.exec('ALTER TABLE roles ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1');
  }
  await targetDb.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_roles_role_code ON roles(role_code);
    UPDATE roles
    SET
      role_code = COALESCE(NULLIF(TRIM(role_code), ''), CASE WHEN id LIKE 'ROLE_%' THEN SUBSTR(id, 6) ELSE UPPER(REPLACE(id, ' ', '_')) END),
      role_name = COALESCE(NULLIF(TRIM(role_name), ''), name),
      is_system_role = CASE
        WHEN id IN (
          'ROLE_SUPER_ADMIN', 'ROLE_ADMIN', 'ROLE_FINANCE_ADMIN', 'ROLE_FINANCE_MANAGER',
          'ROLE_FINANCE_OFFICER', 'ROLE_OPERATIONS_MANAGER', 'ROLE_OPERATIONS_OFFICER',
          'ROLE_REVIEWER', 'ROLE_COMPLIANCE_OFFICER', 'ROLE_CUSTOMER_SUPPORT',
          'ROLE_MEMBER', 'ROLE_CLIENT'
        ) THEN 1
        ELSE is_system_role
      END
    WHERE role_code IS NULL OR role_name IS NULL;
  `);

  const permCols = await targetDb.queryAll<any>('PRAGMA table_info(permissions)');
  const permColNames = new Set(permCols.map((c: any) => c.name));
  if (!permColNames.has('permission_code')) {
    await targetDb.exec('ALTER TABLE permissions ADD COLUMN permission_code TEXT');
  }
  if (!permColNames.has('permission_name')) {
    await targetDb.exec('ALTER TABLE permissions ADD COLUMN permission_name TEXT');
  }
  if (!permColNames.has('is_active')) {
    await targetDb.exec('ALTER TABLE permissions ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1');
  }
  await targetDb.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_permissions_permission_code ON permissions(permission_code);
    UPDATE permissions
    SET
      permission_code = COALESCE(NULLIF(TRIM(permission_code), ''), code),
      permission_name = COALESCE(NULLIF(TRIM(permission_name), ''), code)
    WHERE permission_code IS NULL OR permission_name IS NULL;
  `);

  const rpCols = await targetDb.queryAll<any>('PRAGMA table_info(role_permissions)');
  const rpColNames = new Set(rpCols.map((c: any) => c.name));
  if (!rpColNames.has('id')) {
    await targetDb.exec('ALTER TABLE role_permissions ADD COLUMN id TEXT');
  }
  if (!rpColNames.has('granted_at')) {
    await targetDb.exec('ALTER TABLE role_permissions ADD COLUMN granted_at DATETIME');
  }
  if (!rpColNames.has('granted_by')) {
    await targetDb.exec('ALTER TABLE role_permissions ADD COLUMN granted_by TEXT');
  }
  await targetDb.exec(`
    CREATE INDEX IF NOT EXISTS idx_rp_id ON role_permissions(id);
    UPDATE role_permissions
    SET
      id = COALESCE(NULLIF(TRIM(id), ''), 'rp_' || role_id || '_' || permission_id),
      granted_at = COALESCE(granted_at, CURRENT_TIMESTAMP)
    WHERE id IS NULL OR id = '' OR granted_at IS NULL;
  `);

  const urCols = await targetDb.queryAll<any>('PRAGMA table_info(user_roles)');
  const urColNames = new Set(urCols.map((c: any) => c.name));
  if (!urColNames.has('id')) {
    await targetDb.exec('ALTER TABLE user_roles ADD COLUMN id TEXT');
  }
  if (!urColNames.has('expires_at')) {
    await targetDb.exec('ALTER TABLE user_roles ADD COLUMN expires_at DATETIME');
  }
  if (!urColNames.has('is_active')) {
    await targetDb.exec('ALTER TABLE user_roles ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1');
  }
  if (!urColNames.has('reason')) {
    await targetDb.exec('ALTER TABLE user_roles ADD COLUMN reason TEXT');
  }
  await targetDb.exec(`
    CREATE INDEX IF NOT EXISTS idx_user_roles_active ON user_roles(user_id, is_active, expires_at);
    CREATE INDEX IF NOT EXISTS idx_user_roles_id ON user_roles(id);
    UPDATE user_roles
    SET id = 'ur_' || user_id || '_' || role_id
    WHERE id IS NULL OR id = '';
  `);

  await targetDb.exec(`
    CREATE TABLE IF NOT EXISTS user_permissions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      permission_id TEXT NOT NULL,
      effect TEXT NOT NULL CHECK(effect IN ('ALLOW', 'DENY')),
      reason TEXT NOT NULL,
      granted_by TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      expires_at DATETIME,
      revoked_by TEXT,
      revoked_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, permission_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (permission_id) REFERENCES permissions(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_up_user_active ON user_permissions(user_id, is_active, expires_at);
    CREATE INDEX IF NOT EXISTS idx_up_permission ON user_permissions(permission_id);

    CREATE TABLE IF NOT EXISTS admin_audit_logs (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT NOT NULL,
      target_user_id TEXT,
      target_role_id TEXT,
      action TEXT NOT NULL,
      module TEXT NOT NULL,
      permission_code TEXT,
      old_value TEXT,
      new_value TEXT,
      reason TEXT,
      ip_address TEXT,
      user_agent TEXT,
      correlation_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE RESTRICT
    );

    CREATE INDEX IF NOT EXISTS idx_aal_actor ON admin_audit_logs(actor_user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_aal_target_user ON admin_audit_logs(target_user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_aal_target_role ON admin_audit_logs(target_role_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_aal_module_action ON admin_audit_logs(module, action, created_at);
  `);

  // =========================================================================
  // V17 SCHEMA UPGRADES (User Language Preference & Bilingual Content Support)
  // =========================================================================
  const upLangCols = await targetDb.queryAll<any>('PRAGMA table_info(user_profiles)');
  const upLangColNames = new Set(upLangCols.map((c: any) => c.name));
  if (!upLangColNames.has('preferred_language')) {
    await targetDb.exec("ALTER TABLE user_profiles ADD COLUMN preferred_language TEXT NOT NULL DEFAULT 'fr'");
  }

  const tcCols = await targetDb.queryAll<any>('PRAGMA table_info(task_categories)');
  const tcColNames = new Set(tcCols.map((c: any) => c.name));
  for (const col of ['name_fr', 'name_en', 'description_fr', 'description_en']) {
    if (!tcColNames.has(col)) {
      await targetDb.exec(`ALTER TABLE task_categories ADD COLUMN ${col} TEXT`);
    }
  }

  const mpCols = await targetDb.queryAll<any>('PRAGMA table_info(membership_plans)');
  const mpColNames = new Set(mpCols.map((c: any) => c.name));
  for (const col of ['name_fr', 'name_en', 'description_fr', 'description_en', 'features_fr_json', 'features_en_json']) {
    if (!mpColNames.has(col)) {
      await targetDb.exec(`ALTER TABLE membership_plans ADD COLUMN ${col} TEXT`);
    }
  }

  const tskLangCols = await targetDb.queryAll<any>('PRAGMA table_info(tasks)');
  const tskLangColNames = new Set(tskLangCols.map((c: any) => c.name));
  for (const col of [
    'title_fr',
    'title_en',
    'description_fr',
    'description_en',
    'instructions_fr',
    'instructions_en',
    'required_qualifications_fr',
    'required_qualifications_en',
    'evidence_requirements_fr',
    'evidence_requirements_en',
    'deliverable_summary_fr',
    'deliverable_summary_en',
    'submission_format_fr',
    'submission_format_en',
    'review_criteria_fr',
    'review_criteria_en',
  ]) {
    if (!tskLangColNames.has(col)) {
      await targetDb.exec(`ALTER TABLE tasks ADD COLUMN ${col} TEXT`);
    }
  }

  const notifCols = await targetDb.queryAll<any>('PRAGMA table_info(notifications)');
  const notifColNames = new Set(notifCols.map((c: any) => c.name));
  for (const col of ['title_key', 'message_key', 'params_json']) {
    if (!notifColNames.has(col)) {
      await targetDb.exec(`ALTER TABLE notifications ADD COLUMN ${col} TEXT`);
    }
  }

  // =========================================================================
  // V18 SCHEMA UPGRADES (Departments & Departmental RBAC)
  // =========================================================================
  await targetDb.exec(`
    CREATE TABLE IF NOT EXISTS departments (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      name_fr TEXT,
      name_en TEXT,
      name_ln TEXT,
      description TEXT,
      description_fr TEXT,
      description_en TEXT,
      manager_user_id TEXT,
      is_system INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_departments_active ON departments(is_active, code);
    CREATE INDEX IF NOT EXISTS idx_departments_manager ON departments(manager_user_id);
  `);

  const upDeptCols = await targetDb.queryAll<any>('PRAGMA table_info(user_profiles)');
  const upDeptColNames = new Set(upDeptCols.map((c: any) => c.name));
  for (const col of ['department_id', 'supervisor_user_id', 'department_assigned_by']) {
    if (!upDeptColNames.has(col)) {
      await targetDb.exec(`ALTER TABLE user_profiles ADD COLUMN ${col} TEXT`);
    }
  }
  if (!upDeptColNames.has('department_assigned_at')) {
    await targetDb.exec('ALTER TABLE user_profiles ADD COLUMN department_assigned_at DATETIME');
  }
  await targetDb.exec(`
    CREATE INDEX IF NOT EXISTS idx_up_department ON user_profiles(department_id);
    CREATE INDEX IF NOT EXISTS idx_up_supervisor ON user_profiles(supervisor_user_id);
  `);

  // =========================================================================
  // V19 SCHEMA UPGRADES (Department Assignment History & Bilingual Campaigns)
  // =========================================================================
  await targetDb.exec(`
    CREATE TABLE IF NOT EXISTS department_assignment_history (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      previous_department_id TEXT,
      new_department_id TEXT,
      previous_supervisor_user_id TEXT,
      new_supervisor_user_id TEXT,
      assigned_by TEXT NOT NULL,
      reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (assigned_by) REFERENCES users(id) ON DELETE RESTRICT
    );

    CREATE INDEX IF NOT EXISTS idx_dah_user ON department_assignment_history(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_dah_new_dept ON department_assignment_history(new_department_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_dah_prev_dept ON department_assignment_history(previous_department_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_dah_actor ON department_assignment_history(assigned_by, created_at);
  `);

  const refCampCols = await targetDb.queryAll<any>('PRAGMA table_info(referral_campaigns)');
  const refCampColNames = new Set(refCampCols.map((c: any) => c.name));
  for (const col of ['name_fr', 'name_en', 'description_fr', 'description_en']) {
    if (!refCampColNames.has(col)) {
      await targetDb.exec(`ALTER TABLE referral_campaigns ADD COLUMN ${col} TEXT`);
    }
  }
  await targetDb.execute(
    `UPDATE referral_campaigns
     SET name_fr = COALESCE(NULLIF(TRIM(name_fr), ''), ?),
         name_en = COALESCE(NULLIF(TRIM(name_en), ''), COALESCE(NULLIF(TRIM(name), ''), ?)),
         description_fr = COALESCE(NULLIF(TRIM(description_fr), ''), ?),
         description_en = COALESCE(NULLIF(TRIM(description_en), ''), COALESCE(NULLIF(TRIM(description), ''), ?))
     WHERE id = 'ref_camp_default'`,
    [
      'Programme de parrainage AURUM (1 niveau)',
      'AURUM One-Level Referral Programme',
      'Bonus marketing promotionnel fixe attribué après qu’un filleul a accompli une mission qualifiante approuvée par l’assurance qualité.',
      'Fixed promotional marketing bonus awarded once after a referred member completes a qualifying QA-approved task.',
    ]
  );

  // =========================================================================
  // V20 SCHEMA UPGRADES (User Lifecycle, Password Reset Tokens & Account Types)
  // =========================================================================
  const usersV20Cols = await targetDb.queryAll<any>('PRAGMA table_info(users)');
  const usersV20ColNames = new Set(usersV20Cols.map((c: any) => c.name));
  if (!usersV20ColNames.has('account_type')) {
    await targetDb.exec(`ALTER TABLE users ADD COLUMN account_type TEXT NOT NULL DEFAULT 'MEMBER'`);
  }
  if (!usersV20ColNames.has('last_login_at')) {
    await targetDb.exec(`ALTER TABLE users ADD COLUMN last_login_at DATETIME`);
  }
  if (!usersV20ColNames.has('created_by')) {
    await targetDb.exec(`ALTER TABLE users ADD COLUMN created_by TEXT`);
  }

  await targetDb.exec(`
    CREATE INDEX IF NOT EXISTS idx_users_account_type ON users(account_type, status);
    CREATE INDEX IF NOT EXISTS idx_users_last_login ON users(last_login_at);

    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      purpose TEXT NOT NULL DEFAULT 'PASSWORD_RESET',
      expires_at DATETIME NOT NULL,
      used_at DATETIME,
      requested_ip TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_prt_user ON password_reset_tokens(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_prt_expires ON password_reset_tokens(expires_at, used_at);
  `);

  await targetDb.exec(`
    UPDATE users
    SET account_type = CASE
      WHEN EXISTS (
        SELECT 1 FROM user_roles ur
        WHERE ur.user_id = users.id AND COALESCE(ur.is_active, 1) = 1
          AND ur.role_id IN ('ROLE_SUPER_ADMIN', 'ROLE_ADMIN')
      ) THEN 'ADMINISTRATOR'
      WHEN EXISTS (
        SELECT 1 FROM user_roles ur
        WHERE ur.user_id = users.id AND COALESCE(ur.is_active, 1) = 1
          AND ur.role_id NOT IN ('ROLE_MEMBER', 'ROLE_CLIENT', 'ROLE_SUPER_ADMIN', 'ROLE_ADMIN')
      ) THEN 'STAFF'
      WHEN EXISTS (
        SELECT 1 FROM user_roles ur
        WHERE ur.user_id = users.id AND COALESCE(ur.is_active, 1) = 1
          AND ur.role_id = 'ROLE_CLIENT'
      ) THEN 'CLIENT'
      ELSE 'MEMBER'
    END
    WHERE account_type IS NULL OR account_type = '' OR account_type = 'MEMBER';
  `);

  // =========================================================================
  // V21 SCHEMA UPGRADES (Enforce USD-Only Operational Currency & Remove Demo)
  // Preserves ALL historical CDF and RWF financial/audit rows without
  // deletion or conversion; deactivates demo identities, sessions & RBAC.
  // =========================================================================
  await targetDb.exec(`
    INSERT OR IGNORE INTO system_settings (setting_key, setting_value, value_type, category, description)
    VALUES
      ('DEFAULT_CURRENCY', 'USD', 'STRING', 'FINANCE', 'Sole operational platform currency (USD; stored as integer cents)'),
      ('PESAPAL_LIVE_USD_VERIFIED', 'false', 'BOOLEAN', 'PAYMENTS', 'Explicit verification flag set true only after live USD Pesapal production transactions and settlements are verified'),
      ('MINIMUM_PAYOUT_USD_CENTS', '1000', 'INT', 'FINANCE', 'Minimum audited USD withdrawal threshold in cents ($10.00 USD)'),
      ('WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS', '5000', 'INT', 'FINANCE', 'Dual-approval threshold for USD wallet debits and reversals in cents ($50.00 USD)');

    UPDATE system_settings
    SET setting_value = 'USD'
    WHERE setting_key = 'DEFAULT_CURRENCY' AND setting_value != 'USD';

    UPDATE system_settings
    SET setting_value = 'false'
    WHERE setting_key IN ('DEMO_MARKETPLACE_ENABLED', 'ENABLE_DEMO_SWITCHER')
      AND setting_value != 'false';

    INSERT OR IGNORE INTO referral_marketing_accounts (
      id, name, currency, total_allocated, available_balance, reserved_balance, disbursed_balance
    ) VALUES (
      'ref_mkt_usd', 'AURUM USD Referral Marketing Reserve', 'USD', 0, 0, 0, 0
    );

    UPDATE roles
    SET is_active = 0
    WHERE id = 'ROLE_DEMO_ADMIN' AND COALESCE(is_active, 1) != 0;

    UPDATE permissions
    SET is_active = 0
    WHERE (id = 'perm_demo_sandbox' OR code = 'demo:sandbox_manage' OR permission_code = 'demo:sandbox_manage')
      AND COALESCE(is_active, 1) != 0;

    UPDATE user_roles
    SET is_active = 0, reason = COALESCE(NULLIF(TRIM(reason), ''), 'Demo sandbox role permanently removed')
    WHERE role_id = 'ROLE_DEMO_ADMIN' AND COALESCE(is_active, 1) != 0;

    UPDATE users
    SET status = 'DEACTIVATED'
    WHERE COALESCE(is_demo, 0) = 1 AND deleted_at IS NULL AND status != 'DEACTIVATED';

    UPDATE login_sessions
    SET is_revoked = 1
    WHERE is_revoked = 0 AND user_id IN (SELECT id FROM users WHERE COALESCE(is_demo, 0) = 1);

    UPDATE tasks
    SET status = 'CANCELLED', is_demo_enabled = 0
    WHERE COALESCE(is_demo, 0) = 1 AND (status != 'CANCELLED' OR is_demo_enabled != 0);

    UPDATE business_directory
    SET verification_status = 'ARCHIVED'
    WHERE (COALESCE(is_demo, 0) = 1 OR record_type = 'DEMO_BUSINESS')
      AND verification_status != 'ARCHIVED';
  `);

  // =========================================================================
  // V22/V24 SCHEMA UPGRADES (USD-Only Referral Accounting)
  // The platform uses USD exclusively. Referral monetary values are stored
  // as integer USD cents; legacy RWF and currency-review columns are retired.
  const v22CampCols = await targetDb.queryAll<any>('PRAGMA table_info(referral_campaigns)');
  const v22CampColNames = new Set(v22CampCols.map((c: any) => c.name));
  if (!v22CampColNames.has('currency')) {
    await targetDb.exec("ALTER TABLE referral_campaigns ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD'");
  }
  if (!v22CampColNames.has('bonus_amount_usd_cents')) {
    await targetDb.exec('ALTER TABLE referral_campaigns ADD COLUMN bonus_amount_usd_cents INTEGER');
  }
  if (!v22CampColNames.has('min_qualifying_task_reward_usd_cents')) {
    await targetDb.exec('ALTER TABLE referral_campaigns ADD COLUMN min_qualifying_task_reward_usd_cents INTEGER');
  }

  const v22RefCols = await targetDb.queryAll<any>('PRAGMA table_info(referrals)');
  const v22RefColNames = new Set(v22RefCols.map((c: any) => c.name));
  if (!v22RefColNames.has('currency')) {
    await targetDb.exec("ALTER TABLE referrals ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD'");
  }
  if (!v22RefColNames.has('bonus_amount_usd_cents')) {
    await targetDb.exec('ALTER TABLE referrals ADD COLUMN bonus_amount_usd_cents INTEGER');
  }

  // Preserve legacy referral evidence before any obsolete V22/V24 columns are removed.
  await targetDb.exec(`
    CREATE TABLE IF NOT EXISTS referral_legacy_history_archive (
      source_table TEXT NOT NULL,
      source_id TEXT NOT NULL,
      currency TEXT,
      currency_review_status TEXT,
      currency_review_notes TEXT,
      bonus_amount_rwf INTEGER,
      min_qualifying_task_reward_rwf INTEGER,
      archived_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (source_table, source_id)
    );
  `);
  const archiveState = await targetDb.queryOne<any>(
    `SELECT source_id FROM referral_legacy_history_archive
     WHERE source_table = '__ARCHIVE_STATE__' AND source_id IN ('V24_ARCHIVE_COMPLETE', 'V24_ARCHIVE_INCOMPLETE') LIMIT 1`
  );
  let archiveComplete = !archiveState || archiveState.source_id === 'V24_ARCHIVE_COMPLETE';
  const archiveLegacyTable = async (tableName: 'referral_campaigns' | 'referrals') => {
    const info = await targetDb.queryAll<any>(`PRAGMA table_info(${tableName})`);
    const available = new Set(info.map((column: any) => String(column.name || '').toLowerCase()));
    const required = tableName === 'referral_campaigns'
      ? ['id', 'currency', 'currency_review_status', 'currency_review_notes', 'bonus_amount_rwf', 'min_qualifying_task_reward_rwf']
      : ['id', 'currency', 'currency_review_status', 'currency_review_notes', 'bonus_amount_rwf'];
    const missing = required.filter((column) => !available.has(column));
    if (missing.length > 0) {
      const rowCount = await targetDb.queryOne<any>(`SELECT COUNT(*) AS cnt FROM ${tableName}`);
      if (Number(rowCount?.cnt || 0) > 0) archiveComplete = false;
      return;
    }
    const pick = (name: string) => available.has(name) ? '`' + name + '`' : 'NULL';
    const minReward = tableName === 'referral_campaigns' ? pick('min_qualifying_task_reward_rwf') : 'NULL';
    await targetDb.exec(
      'INSERT OR IGNORE INTO referral_legacy_history_archive ' +
      '(source_table, source_id, currency, currency_review_status, currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf) ' +
      'SELECT ' + "'" + tableName + "', CAST(id AS TEXT), " +
      pick('currency') + ', ' + pick('currency_review_status') + ', ' +
      pick('currency_review_notes') + ', ' + pick('bonus_amount_rwf') + ', ' + minReward +
      ' FROM `' + tableName + '`'
    );
  };
  if (!archiveState) {
    await archiveLegacyTable('referral_campaigns');
    await archiveLegacyTable('referrals');
  }
  if (!archiveState) {
    await targetDb.execute(
      `INSERT OR IGNORE INTO referral_legacy_history_archive
       (source_table, source_id) VALUES ('__ARCHIVE_STATE__', '${archiveComplete ? 'V24_ARCHIVE_COMPLETE' : 'V24_ARCHIVE_INCOMPLETE'}')`
    );
  }

  // Enforce the clean USD policy on any pre-existing development rows without
  // converting legacy amounts. Only the canonical campaign receives defaults.
  await targetDb.exec(`
    UPDATE referral_campaigns
    SET bonus_amount_usd_cents = CASE
          WHEN id = 'ref_camp_usd_default' OR code = 'AURUM_ONE_LEVEL_USD'
            THEN COALESCE(bonus_amount_usd_cents, 200)
          ELSE bonus_amount_usd_cents
        END,
        min_qualifying_task_reward_usd_cents = CASE
          WHEN id = 'ref_camp_usd_default' OR code = 'AURUM_ONE_LEVEL_USD'
            THEN COALESCE(min_qualifying_task_reward_usd_cents, 100)
          ELSE min_qualifying_task_reward_usd_cents
        END,
        is_active = CASE
          WHEN UPPER(TRIM(COALESCE(currency, ''))) != 'USD' THEN 0
          WHEN id = 'ref_camp_usd_default' OR code = 'AURUM_ONE_LEVEL_USD' THEN is_active
          WHEN bonus_amount_usd_cents IS NULL OR min_qualifying_task_reward_usd_cents IS NULL THEN 0
          ELSE is_active
        END;

    INSERT OR IGNORE INTO referral_campaigns (
      id, code, name, name_fr, name_en, description, description_fr, description_en,
      is_active, currency, bonus_amount_usd_cents, min_qualifying_task_reward_usd_cents,
      min_qualifying_tasks, max_total_bonuses, max_bonuses_per_referrer,
      require_verified_referrer, require_referred_verified
    ) VALUES (
      'ref_camp_usd_default', 'AURUM_ONE_LEVEL_USD',
      'AURUM One-Level Referral Programme (USD)',
      'Programme de parrainage AURUM (1 niveau — USD)',
      'AURUM One-Level Referral Programme (USD)',
      'Fixed promotional marketing bonus ($2.00 USD) awarded once after a referred member completes a qualifying QA-approved task.',
      'Bonus marketing promotionnel fixe (2,00 $ USD) attribué après qu’un filleul a accompli une mission qualifiante approuvée par l’assurance qualité.',
      'Fixed promotional marketing bonus ($2.00 USD) awarded once after a referred member completes a qualifying QA-approved task.',
      1, 'USD', 200, 100, 1, NULL, 25, 1, 0
    );
  `);

  // Drop obsolete columns from databases initialized by the earlier mixed-
  // currency schema. SQLite 3.35+ supports ALTER TABLE DROP COLUMN.
  const obsoleteReferralColumns: Array<[string, string[]]> = [
    ['referral_campaigns', ['currency_review_status', 'currency_review_notes', 'bonus_amount_rwf', 'min_qualifying_task_reward_rwf']],
    ['referrals', ['currency_review_status', 'currency_review_notes', 'bonus_amount_rwf']],
  ];
  for (const [tableName, columns] of obsoleteReferralColumns) {
    const tableInfo = await targetDb.queryAll<any>(`PRAGMA table_info(${tableName})`);
    const existing = new Set(tableInfo.map((column: any) => column.name));
    for (const column of columns) {
      if (existing.has(column)) {
        await targetDb.exec(`ALTER TABLE ${tableName} DROP COLUMN ${column}`);
      }
    }
  }

  await targetDb.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_ref_campaigns_default_currency_usd
    AFTER INSERT ON referral_campaigns
    WHEN NEW.currency IS NULL OR TRIM(NEW.currency) = ''
    BEGIN
      UPDATE referral_campaigns SET currency = 'USD' WHERE id = NEW.id;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_referrals_default_currency_usd
    AFTER INSERT ON referrals
    WHEN NEW.currency IS NULL OR TRIM(NEW.currency) = ''
    BEGIN
      UPDATE referrals SET currency = 'USD' WHERE id = NEW.id;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_ref_campaigns_reject_non_usd_insert
    BEFORE INSERT ON referral_campaigns
    WHEN NEW.currency IS NOT NULL AND TRIM(NEW.currency) != '' AND UPPER(TRIM(NEW.currency)) != 'USD'
    BEGIN
      SELECT RAISE(ABORT, 'Only USD referral campaigns are supported');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_ref_campaigns_reject_non_usd_update
    BEFORE UPDATE OF currency ON referral_campaigns
    WHEN NEW.currency IS NOT NULL AND TRIM(NEW.currency) != '' AND UPPER(TRIM(NEW.currency)) != 'USD'
    BEGIN
      SELECT RAISE(ABORT, 'Only USD referral campaigns are supported');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_referrals_reject_non_usd_insert
    BEFORE INSERT ON referrals
    WHEN NEW.currency IS NOT NULL AND TRIM(NEW.currency) != '' AND UPPER(TRIM(NEW.currency)) != 'USD'
    BEGIN
      SELECT RAISE(ABORT, 'Only USD referrals are supported');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_referrals_reject_non_usd_update
    BEFORE UPDATE OF currency ON referrals
    WHEN NEW.currency IS NOT NULL AND TRIM(NEW.currency) != '' AND UPPER(TRIM(NEW.currency)) != 'USD'
    BEGIN
      SELECT RAISE(ABORT, 'Only USD referrals are supported');
    END;
  `);

  // V23 SCHEMA UPGRADES (Member Manual Deposits & Payout Reversal Tracking)
  // =========================================================================
  await targetDb.exec(`
    CREATE TABLE IF NOT EXISTS wallet_deposit_requests (
      id TEXT PRIMARY KEY,
      request_reference TEXT NOT NULL UNIQUE,
      wallet_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      payment_method TEXT NOT NULL,
      external_reference TEXT NOT NULL,
      external_reference_normalized TEXT UNIQUE,
      evidence_required INTEGER NOT NULL DEFAULT 1,
      evidence_file_path TEXT,
      evidence_original_name TEXT,
      evidence_mime_type TEXT,
      evidence_size_bytes INTEGER,
      evidence_sha256 TEXT,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
      review_reason TEXT,
      reviewed_by TEXT,
      reviewed_at DATETIME,
      posted_transaction_id TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE RESTRICT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
      FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL,
      FOREIGN KEY (posted_transaction_id) REFERENCES wallet_transactions(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_wdep_user_created ON wallet_deposit_requests(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_wdep_status_created ON wallet_deposit_requests(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_wdep_wallet ON wallet_deposit_requests(wallet_id);

    CREATE TABLE IF NOT EXISTS wallet_deposit_events (
      id TEXT PRIMARY KEY,
      deposit_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      action TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      notes TEXT,
      metadata_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (deposit_id) REFERENCES wallet_deposit_requests(id) ON DELETE RESTRICT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
      FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE RESTRICT
    );

    CREATE INDEX IF NOT EXISTS idx_wdepe_deposit_created ON wallet_deposit_events(deposit_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_wdepe_user_created ON wallet_deposit_events(user_id, created_at);
  `);

  const wdepeDdl = await targetDb.queryOne<{ sql?: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'wallet_deposit_events'"
  );
  if (wdepeDdl?.sql && /ON\s+DELETE\s+CASCADE/i.test(wdepeDdl.sql)) {
    await targetDb.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE wallet_deposit_events_v136 (
        id TEXT PRIMARY KEY,
        deposit_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        action TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        notes TEXT,
        metadata_json TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (deposit_id) REFERENCES wallet_deposit_requests(id) ON DELETE RESTRICT,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
        FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE RESTRICT
      );
      INSERT INTO wallet_deposit_events_v136 (id, deposit_id, user_id, action, from_status, to_status, actor_id, notes, metadata_json, created_at)
      SELECT id, deposit_id, user_id, action, from_status, to_status, actor_id, notes, metadata_json, created_at FROM wallet_deposit_events;
      DROP TABLE wallet_deposit_events;
      ALTER TABLE wallet_deposit_events_v136 RENAME TO wallet_deposit_events;
      CREATE INDEX IF NOT EXISTS idx_wdepe_deposit_created ON wallet_deposit_events(deposit_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_wdepe_user_created ON wallet_deposit_events(user_id, created_at);
      PRAGMA foreign_keys = ON;
    `);
  }

  const wdrV23Cols = await targetDb.queryAll<any>('PRAGMA table_info(wallet_withdrawal_requests)');
  const wdrV23ColNames = new Set(wdrV23Cols.map((c: any) => c.name));
  if (!wdrV23ColNames.has('reversed_payout_tx_id')) {
    await targetDb.exec('ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversed_payout_tx_id TEXT');
  }
  if (!wdrV23ColNames.has('reversal_reason')) {
    await targetDb.exec('ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_reason TEXT');
  }
  if (!wdrV23ColNames.has('reversed_by')) {
    await targetDb.exec('ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversed_by TEXT');
  }
  if (!wdrV23ColNames.has('reversed_at')) {
    await targetDb.exec('ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversed_at DATETIME');
  }
  if (!wdrV23ColNames.has('reversal_external_reference')) {
    await targetDb.exec('ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_external_reference TEXT');
  }
  await targetDb.exec(`
    CREATE INDEX IF NOT EXISTS idx_wwdr_reversed_payout_tx ON wallet_withdrawal_requests(reversed_payout_tx_id);
  `);

  // =========================================================================
  // V25 SCHEMA UPGRADES (Wallet Security Hardening: Idempotency Ownership &
  // Payload Binding + Completed Payout Reversal Evidence & Dual Control)
  // =========================================================================
  await targetDb.exec(`
    CREATE TABLE IF NOT EXISTS financial_idempotency_keys (
      idempotency_key TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      operation_type TEXT NOT NULL,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL,
      reference_type TEXT,
      reference_id TEXT,
      payload_hash TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_fik_owner_op ON financial_idempotency_keys(owner_id, operation_type, created_at);
  `);

  const hashTables = [
    'wallet_transactions',
    'wallet_withdrawal_requests',
    'wallet_deposit_requests',
    'wallet_adjustment_requests',
    'membership_payments',
    'client_funding_transactions',
    'company_fund_transactions',
    'referral_marketing_transactions',
  ];
  for (const tbl of hashTables) {
    const tblCols = await targetDb.queryAll<any>(`PRAGMA table_info(${tbl})`);
    const tblColNames = new Set(tblCols.map((c: any) => c.name));
    if (!tblColNames.has('idempotency_payload_hash')) {
      await targetDb.exec(`ALTER TABLE ${tbl} ADD COLUMN idempotency_payload_hash TEXT`);
    }
  }

  const wdrV25Cols = await targetDb.queryAll<any>('PRAGMA table_info(wallet_withdrawal_requests)');
  const wdrV25ColNames = new Set(wdrV25Cols.map((c: any) => c.name));
  const missingV25WdrAlters: Array<[string, string]> = [
    ['reversal_status', "ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_status TEXT NOT NULL DEFAULT 'NONE'"],
    ['reversal_submitted_by', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_submitted_by TEXT'],
    ['reversal_submitted_at', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_submitted_at DATETIME'],
    ['reversal_verified_by', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_verified_by TEXT'],
    ['reversal_verified_at', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_verified_at DATETIME'],
    ['reversal_verification_notes', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_verification_notes TEXT'],
    ['reversal_evidence_reference', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_evidence_reference TEXT'],
    ['reversal_evidence_source', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_evidence_source TEXT'],
    ['reversal_evidence_file_path', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_evidence_file_path TEXT'],
    ['reversal_evidence_original_name', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_evidence_original_name TEXT'],
    ['reversal_evidence_mime_type', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_evidence_mime_type TEXT'],
    ['reversal_evidence_size_bytes', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_evidence_size_bytes INTEGER'],
    ['reversal_evidence_sha256', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_evidence_sha256 TEXT'],
    ['reversal_reconciled_by', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_reconciled_by TEXT'],
    ['reversal_reconciled_at', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_reconciled_at DATETIME'],
    ['reversal_reconciliation_notes', 'ALTER TABLE wallet_withdrawal_requests ADD COLUMN reversal_reconciliation_notes TEXT'],
  ];
  for (const [col, sql] of missingV25WdrAlters) {
    if (!wdrV25ColNames.has(col)) {
      await targetDb.exec(sql);
    }
  }

  await targetDb.exec(`
    CREATE INDEX IF NOT EXISTS idx_wwdr_reversal_status ON wallet_withdrawal_requests(reversal_status, status);
    CREATE INDEX IF NOT EXISTS idx_wwdr_reversal_ext_ref ON wallet_withdrawal_requests(reversal_external_reference);

    -- V27 cleanup: remove obsolete WALLET_CREDIT_APPROVAL_MODE setting while preserving all financial and audit records.
    DELETE FROM system_settings WHERE setting_key = 'WALLET_CREDIT_APPROVAL_MODE';
  `);
}
