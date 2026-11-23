#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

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
const sewBg = await import(path.join(sewDir, 'schema_engine_bg.js'));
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
  bindMigrationAwareSqlAdapterFactory,
} = require('@prisma/driver-adapter-utils');

const DEFAULT_DB_URL =
  'postgresql://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable';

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
      const existsRes = await client.query(
        'SELECT 1 FROM pg_database WHERE datname = $1',
        [dbName]
      );
      if (existsRes.rowCount === 0) {
        const escaped = dbName.replace(/"/g, '""');
        await client.query(`CREATE DATABASE "${escaped}"`);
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
  const adapterFactory = bindMigrationAwareSqlAdapterFactory(
    new PrismaPg(activePool)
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

async function dispatchRpc(method, params) {
  const engine = await getEngine(extractConnectionUrl(params));
  switch (method) {
    case 'applyMigrations':
      return engine.applyMigrations(params);
    case 'createMigration':
      return engine.createMigration(params);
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
    case 'evaluateDataLoss':
      return engine.evaluateDataLoss(params);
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
      const rawMessage = err instanceof Error ? err.message : String(err);
      let errorData = { is_panic: false, message: rawMessage };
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
