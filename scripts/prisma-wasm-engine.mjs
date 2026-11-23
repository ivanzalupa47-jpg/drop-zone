#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

let lastWasmPanicMessage = null;
globalThis.PRISMA_WASM_PANIC_REGISTRY = {
  set_message(msg) {
    lastWasmPanicMessage = String(msg);
  },
};

const argv = process.argv.slice(2);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const isVersionCmd = argv.includes('--version') || argv.includes('-V');
const cliIdx = argv.indexOf('cli');
const cliSubcommand = cliIdx >= 0 ? argv[cliIdx + 1] : null;

const earlyLines = [];
let onLineHandler = (line) => {
  earlyLines.push(line);
};
let stdinClosed = false;
let onCloseHandler = () => {
  stdinClosed = true;
};

if (!isVersionCmd && !cliSubcommand) {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  rl.on('line', (line) => onLineHandler(line));
  rl.on('close', () => onCloseHandler());
}

const sewDir = path.join(
  projectRoot,
  'node_modules',
  '@prisma',
  'schema-engine-wasm'
);
const sewBgUrl = pathToFileURL(path.join(sewDir, 'schema_engine_bg.js')).href;
const sewBg = await import(sewBgUrl);
const wasmBytes = fs.readFileSync(path.join(sewDir, 'schema_engine_bg.wasm'));
const wasmModule = new WebAssembly.Module(wasmBytes);
const wasmInstance = new WebAssembly.Instance(wasmModule, {
  './schema_engine_bg.js': sewBg,
});
sewBg.__wbg_set_wasm(wasmInstance.exports);
wasmInstance.exports.__wbindgen_start();

if (isVersionCmd) {
  process.stdout.write(`schema-engine-wasm ${sewBg.version()}\n`);
  process.exit(0);
}

const datamodelPaths = [];
let cliDatasource = null;

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--datamodels' && argv[i + 1]) {
    datamodelPaths.push(argv[i + 1]);
    i += 1;
  } else if (arg === '--datasource' && argv[i + 1]) {
    try {
      cliDatasource = JSON.parse(argv[i + 1]);
    } catch {
      cliDatasource = null;
    }
    i += 1;
  }
}

const { Client, Pool } = require('pg');
const { PrismaPg } = require('@prisma/adapter-pg');
const {
  ColumnTypeEnum,
  bindMigrationAwareSqlAdapterFactory,
} = require('@prisma/driver-adapter-utils');

const DEFAULT_DB_URL =
  'postgresql://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable';

// PostgreSQL internal single-byte system catalog type `"char"` (OID 18, used in pg_constraint.contype,
// pg_class.relkind, pg_attribute.attidentity/attgenerated) must deserialize as ColumnTypeEnum.Character (6)
// for sql-schema-describer's `.as_char()`, whereas @prisma/adapter-pg@7.10.1 omits OID 18 in fieldToColumnType.
const PG_INTERNAL_CHAR_OID = 18;
const PG_BPCHAR_OID = 1042;

function wrapQueryableWithCatalogCharSupport(adapter) {
  if (!adapter || adapter.__dzCatalogCharWrapped) {
    return adapter;
  }
  adapter.__dzCatalogCharWrapped = true;

  const origPerformIO = adapter.performIO.bind(adapter);
  const origQueryRaw = adapter.queryRaw.bind(adapter);
  const origStartTx = adapter.startTransaction?.bind(adapter);
  let queryQueue = Promise.resolve();

  adapter.queryRaw = (query) => {
    const run = async () => {
      let charIndices = [];
      adapter.performIO = async (q) => {
        const res = await origPerformIO(q);
        if (res && Array.isArray(res.fields)) {
          charIndices = [];
          res.fields.forEach((field, idx) => {
            if (field && field.dataTypeID === PG_INTERNAL_CHAR_OID) {
              field.dataTypeID = PG_BPCHAR_OID;
              charIndices.push(idx);
            }
          });
        }
        return res;
      };
      try {
        const out = await origQueryRaw(query);
        if (charIndices.length > 0 && out && Array.isArray(out.columnTypes)) {
          for (const idx of charIndices) {
            if (idx < out.columnTypes.length) {
              out.columnTypes[idx] = ColumnTypeEnum.Character;
            }
          }
        }
        return out;
      } finally {
        adapter.performIO = origPerformIO;
      }
    };

    const next = queryQueue.then(run);
    queryQueue = next.catch(() => {});
    return next;
  };

  if (origStartTx) {
    adapter.startTransaction = async (...args) => {
      const tx = await origStartTx(...args);
      return wrapQueryableWithCatalogCharSupport(tx);
    };
  }

  return adapter;
}

function extractConnectionUrl(params) {
  if (typeof cliDatasource === 'string') return cliDatasource;
  if (cliDatasource?.url) return cliDatasource.url;
  if (params?.url) return params.url;
  if (params?.datasource?.url) return params.datasource.url;
  if (params?.datasourceType?.url) return params.datasourceType.url;
  if (params?.to?.url) return params.to.url;
  if (params?.from?.url) return params.from.url;
  return process.env.DATABASE_URL || DEFAULT_DB_URL;
}

function normalizeDbUrlIdentity(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host =
      parsed.hostname === 'localhost' ? '127.0.0.1' : parsed.hostname;
    const port = parsed.port || '5432';
    const db =
      decodeURIComponent(parsed.pathname.replace(/^\//, '')) || 'postgres';
    const schema = parsed.searchParams.get('schema') || 'public';
    return `${host}:${port}/${db}?schema=${schema}`;
  } catch {
    return String(rawUrl).trim();
  }
}

function isLocalhostUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1'
    );
  } catch {
    return false;
  }
}

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

if (cliSubcommand) {
  const connectionString = extractConnectionUrl(null);
  try {
    if (cliSubcommand === 'can-connect-to-database') {
      const client = new Client({
        connectionString,
        connectionTimeoutMillis: 8000,
      });
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      process.exit(0);
    } else if (cliSubcommand === 'create-database') {
      const parsed = new URL(connectionString);
      const dbName =
        decodeURIComponent(parsed.pathname.replace(/^\//, '')) || 'postgres';
      const adminUrl = new URL(connectionString);
      adminUrl.pathname = '/postgres';
      const client = new Client({
        connectionString: adminUrl.toString(),
        connectionTimeoutMillis: 8000,
      });
      await client.connect();
      const verRes = await client.query('SELECT version() AS v');
      const isPglite = /wasm32|emcc/i.test(String(verRes.rows[0]?.v ?? ''));
      if (!isPglite) {
        const existsRes = await client.query(
          'SELECT 1 FROM pg_database WHERE datname = $1',
          [dbName]
        );
        if (existsRes.rowCount === 0) {
          const escaped = dbName.replace(/"/g, '""');
          await client.query(`CREATE DATABASE "${escaped}"`);
        }
      }
      await client.end();
      process.exit(0);
    } else {
      throw new Error(`Unsupported cli command: ${cliSubcommand}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write('\n');
    process.stderr.write(
      `${JSON.stringify({
        level: 'ERROR',
        target: 'schema_engine::logger',
        fields: { error_code: 'P1001', message },
      })}\n`
    );
    process.exit(1);
  }
}

const initialDatamodels = datamodelPaths
  .filter((p) => fs.existsSync(p))
  .map((p) => [p, fs.readFileSync(p, 'utf8')]);

const activeShadowCleanups = new Set();

async function createEphemeralPgliteShadowAdapter() {
  const pgliteModUrl = pathToFileURL(
    require.resolve('@electric-sql/pglite')
  ).href;
  const pgliteSocketModUrl = pathToFileURL(
    require.resolve('@electric-sql/pglite-socket')
  ).href;
  const { PGlite } = await import(pgliteModUrl);
  const { PGLiteSocketServer } = await import(pgliteSocketModUrl);

  const shadowPort = await allocateLoopbackPort();
  // Pure in-memory PGlite instance (no dataDir) — 100% isolated from any live/user database
  const shadowDb = await PGlite.create();
  const shadowServer = new PGLiteSocketServer({
    db: shadowDb,
    host: '127.0.0.1',
    port: shadowPort,
    maxConnections: 4,
  });
  await shadowServer.start();

  const shadowUrl = `postgresql://postgres:postgres@127.0.0.1:${shadowPort}/postgres?sslmode=disable`;
  const shadowPool = new Pool({
    connectionString: shadowUrl,
    max: 1,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
  });

  const shadowFactory = new PrismaPg(shadowPool);
  const shadowAdapter = wrapQueryableWithCatalogCharSupport(
    await shadowFactory.connect()
  );

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    activeShadowCleanups.delete(cleanup);
    try {
      await shadowAdapter.dispose();
    } catch {
      // ignore
    }
    await shadowPool.end().catch(() => {});
    await shadowServer.stop().catch(() => {});
    await shadowDb.close().catch(() => {});
  };
  activeShadowCleanups.add(cleanup);

  return new Proxy(shadowAdapter, {
    get(target, prop, receiver) {
      if (prop === 'dispose') {
        return cleanup;
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

function createIsolatedMigrationAdapterFactory(connectionString, mainPool) {
  const baseFactory = new PrismaPg(mainPool);

  const customFactory = {
    adapterName: baseFactory.adapterName,
    provider: baseFactory.provider,
    connect: async () =>
      wrapQueryableWithCatalogCharSupport(await baseFactory.connect()),
    connectToShadowDb: async () => {
      const explicitShadowUrl = process.env.SHADOW_DATABASE_URL?.trim();
      if (explicitShadowUrl) {
        if (
          normalizeDbUrlIdentity(explicitShadowUrl) ===
          normalizeDbUrlIdentity(connectionString)
        ) {
          throw new Error(
            'SHADOW_DATABASE_URL must never point to the primary DATABASE_URL.'
          );
        }
        const explicitPool = new Pool({
          connectionString: explicitShadowUrl,
          max: 1,
          idleTimeoutMillis: 10000,
          connectionTimeoutMillis: 10000,
        });
        const explicitAdapter = wrapQueryableWithCatalogCharSupport(
          await new PrismaPg(explicitPool).connect()
        );
        let disposed = false;
        const disposeExplicit = async () => {
          if (disposed) return;
          disposed = true;
          activeShadowCleanups.delete(disposeExplicit);
          await explicitAdapter.dispose().catch(() => {});
          await explicitPool.end().catch(() => {});
        };
        activeShadowCleanups.add(disposeExplicit);
        return new Proxy(explicitAdapter, {
          get(target, prop, receiver) {
            if (prop === 'dispose') return disposeExplicit;
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
      }

      // Probe server flavor via read-only SELECT without running DDL on the primary DB
      let useEphemeralPglite = false;
      let mainDbName = 'postgres';
      try {
        const probe = await mainPool.query(
          "SELECT version() AS v, current_database() AS db, current_setting('data_directory', true) AS dd"
        );
        const row = probe.rows[0] ?? {};
        mainDbName = String(row.db || 'postgres');
        const ver = String(row.v || '');
        const dd = String(row.dd || '');
        if (/wasm32|emcc/i.test(ver) || dd.startsWith('/pglite')) {
          useEphemeralPglite = true;
        }
      } catch (err) {
        if (isLocalhostUrl(connectionString)) {
          useEphemeralPglite = true;
        } else {
          throw err;
        }
      }

      if (useEphemeralPglite) {
        return createEphemeralPgliteShadowAdapter();
      }

      // External multi-database PostgreSQL server: create a dedicated temporary database
      // and verify current_database() != mainDbName before returning the shadow adapter.
      const shadowDbName = `prisma_migrate_shadow_db_${crypto.randomUUID()}`;
      const escapedShadowDb = shadowDbName.replace(/"/g, '""');
      await mainPool.query(`CREATE DATABASE "${escapedShadowDb}"`);

      const shadowParsedUrl = new URL(connectionString);
      shadowParsedUrl.pathname = `/${encodeURIComponent(shadowDbName)}`;
      const shadowPool = new Pool({
        connectionString: shadowParsedUrl.toString(),
        max: 1,
        idleTimeoutMillis: 10000,
        connectionTimeoutMillis: 10000,
      });

      try {
        const verifyRes = await shadowPool.query(
          'SELECT current_database() AS db'
        );
        const connectedDb = String(verifyRes.rows[0]?.db || '');
        if (connectedDb !== shadowDbName || connectedDb === mainDbName) {
          throw new Error(
            `Shadow database isolation check failed: expected "${shadowDbName}", connected to "${connectedDb}".`
          );
        }
      } catch (err) {
        await shadowPool.end().catch(() => {});
        await mainPool
          .query(`DROP DATABASE IF EXISTS "${escapedShadowDb}"`)
          .catch(() => {});
        throw err;
      }

      const extShadowAdapter = wrapQueryableWithCatalogCharSupport(
        await new PrismaPg(shadowPool).connect()
      );
      let disposed = false;
      const disposeExternalShadow = async () => {
        if (disposed) return;
        disposed = true;
        activeShadowCleanups.delete(disposeExternalShadow);
        await extShadowAdapter.dispose().catch(() => {});
        await shadowPool.end().catch(() => {});
        await mainPool
          .query(`DROP DATABASE IF EXISTS "${escapedShadowDb}"`)
          .catch(() => {});
      };
      activeShadowCleanups.add(disposeExternalShadow);

      return new Proxy(extShadowAdapter, {
        get(target, prop, receiver) {
          if (prop === 'dispose') return disposeExternalShadow;
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    },
  };

  for (const sym of Object.getOwnPropertySymbols(baseFactory)) {
    customFactory[sym] = baseFactory[sym];
  }

  return bindMigrationAwareSqlAdapterFactory(customFactory);
}

let activePool = null;
let activeEngine = null;
let activeUrl = null;

async function getEngine(connectionString) {
  if (activeEngine && activeUrl === connectionString) {
    return activeEngine;
  }
  if (activeEngine) {
    try {
      activeEngine.free();
    } catch {
      // ignore
    }
    activeEngine = null;
  }
  if (activePool) {
    await activePool.end().catch(() => {});
    activePool = null;
  }

  activeUrl = connectionString;
  activePool = new Pool({
    connectionString,
    max: 1,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
  });
  const adapterFactory = createIsolatedMigrationAdapterFactory(
    connectionString,
    activePool
  );
  activeEngine = await sewBg.SchemaEngine.new(
    {
      datamodels: initialDatamodels.length > 0 ? initialDatamodels : undefined,
    },
    (logLine) => {
      if (logLine) {
        process.stderr.write(`${logLine}\n`);
      }
    },
    adapterFactory
  );
  return activeEngine;
}

let printRpcId = 100000;
const pendingHostResponses = new Map();

function sendPrintToHost(content) {
  return new Promise((resolve) => {
    const id = (printRpcId += 1);
    pendingHostResponses.set(id, resolve);
    process.stdout.write(
      `${JSON.stringify({
        id,
        jsonrpc: '2.0',
        method: 'print',
        params: { content },
      })}\n`
    );
  });
}

function formatMigrationTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    String(date.getUTCFullYear()) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds())
  );
}

function sanitizeMigrationSlug(rawName) {
  return (
    String(rawName || 'migration')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'migration'
  );
}

async function computeShadowDiffScript(engine, migrationsList, schema, filters) {
  const res = await engine.diff({
    from: {
      tag: 'migrations',
      ...migrationsList,
    },
    to: {
      tag: 'schemaDatamodel',
      ...schema,
    },
    script: true,
    exitCode: true,
    filters: filters ?? { externalTables: [], externalEnums: [] },
  });

  const sql = typeof res?.stdout === 'string' ? res.stdout : '';
  const statements = sql
    .split(';')
    .map((s) =>
      s
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .trim()
    )
    .filter((s) => s.length > 0);

  return {
    exitCode: res?.exitCode ?? 0,
    sql,
    statements,
  };
}

async function dispatchRpc(method, params) {
  lastWasmPanicMessage = null;
  const engine = await getEngine(extractConnectionUrl(params));
  switch (method) {
    case 'applyMigrations':
      return engine.applyMigrations(params);
    case 'createMigration': {
      try {
        return await engine.createMigration(params);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('PostgreSQL shadow DB must be provided')) {
          throw err;
        }
        const diffOut = await computeShadowDiffScript(
          engine,
          params.migrationsList,
          params.schema,
          params.filters
        );
        const generatedMigrationName = `${formatMigrationTimestamp()}_${sanitizeMigrationSlug(params.migrationName)}`;
        const hasChanges =
          diffOut.exitCode === 2 && diffOut.statements.length > 0;
        return {
          connectorType: 'postgresql',
          generatedMigrationName,
          migrationScript: hasChanges
            ? diffOut.sql
            : params.draft
              ? '-- This is an empty migration.\n'
              : null,
          extension: 'sql',
        };
      }
    }
    case 'dbExecute': {
      await engine.dbExecute(params);
      return {};
    }
    case 'debugPanic':
      engine.debugPanic();
      return {};
    case 'devDiagnostic':
      return engine.devDiagnostic(params);
    case 'diagnoseMigrationHistory':
      return engine.diagnoseMigrationHistory(params);
    case 'diff': {
      const res = await engine.diff(params);
      if (typeof res?.stdout === 'string' && res.stdout.length > 0) {
        await sendPrintToHost(res.stdout.replace(/\n$/, ''));
      }
      return { exitCode: res?.exitCode ?? 0 };
    }
    case 'ensureConnectionValidity':
      return engine.ensureConnectionValidity(params);
    case 'evaluateDataLoss': {
      try {
        return await engine.evaluateDataLoss(params);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('PostgreSQL shadow DB must be provided')) {
          throw err;
        }
        const diffOut = await computeShadowDiffScript(
          engine,
          params.migrationsList,
          params.schema,
          params.filters
        );
        const warnings = [];
        diffOut.statements.forEach((stmt, idx) => {
          if (/\bDROP\s+(TABLE|COLUMN)\b/i.test(stmt)) {
            warnings.push({
              stepIndex: idx,
              message: `Statement may drop existing data: ${stmt.slice(0, 120)}`,
            });
          }
        });
        return {
          migrationSteps: diffOut.statements.length,
          unexecutableSteps: [],
          warnings,
        };
      }
    }
    case 'getDatabaseVersion':
      return engine.version(params ?? null);
    case 'introspect':
      return engine.introspect(params);
    case 'introspectSql':
      return engine.introspectSql(params);
    case 'markMigrationApplied':
      return engine.markMigrationApplied(params);
    case 'markMigrationRolledBack':
      return engine.markMigrationRolledBack(params);
    case 'reset': {
      await engine.reset(params);
      return {};
    }
    case 'schemaPush':
      return engine.schemaPush(params);
    default:
      throw new Error(`Unsupported SchemaEngine RPC method: ${method}`);
  }
}

let processingChain = Promise.resolve();

function handleInputLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.method === undefined && pendingHostResponses.has(msg.id)) {
    const resolve = pendingHostResponses.get(msg.id);
    pendingHostResponses.delete(msg.id);
    resolve(msg.result);
    return;
  }

  processingChain = processingChain.then(async () => {
    try {
      const result = await dispatchRpc(msg.method, msg.params);
      process.stdout.write(
        `${JSON.stringify({
          id: msg.id,
          jsonrpc: '2.0',
          result: result ?? {},
        })}\n`
      );
    } catch (err) {
      const rawMessage =
        lastWasmPanicMessage ||
        (err instanceof Error ? err.message : String(err));
      let errorData = {
        is_panic: Boolean(lastWasmPanicMessage),
        message: rawMessage,
      };
      try {
        const parsed = JSON.parse(rawMessage);
        if (parsed && typeof parsed === 'object' && parsed.message) {
          errorData = {
            is_panic: Boolean(parsed.is_panic),
            message: parsed.message,
            error_code: parsed.error_code,
            meta: parsed.meta,
          };
        }
      } catch {
        // plain error message
      }
      process.stdout.write(
        `${JSON.stringify({
          id: msg.id,
          jsonrpc: '2.0',
          error: {
            code: 4466,
            message: 'An error happened. Check the data field for details.',
            data: errorData,
          },
        })}\n`
      );
    }
  });
}

async function handleClose() {
  await processingChain;
  for (const cleanup of [...activeShadowCleanups]) {
    await cleanup().catch(() => {});
  }
  if (activeEngine) {
    try {
      activeEngine.free();
    } catch {
      // ignore
    }
  }
  if (activePool) {
    await activePool.end().catch(() => {});
  }
  process.exit(0);
}

onLineHandler = handleInputLine;
onCloseHandler = () => {
  void handleClose();
};

for (const buffered of earlyLines.splice(0)) {
  handleInputLine(buffered);
}
if (stdinClosed) {
  void handleClose();
}
