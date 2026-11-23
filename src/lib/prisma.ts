import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool, PoolClient } from 'pg';

export const DEFAULT_DB_URL =
  'postgresql://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable';

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
  pgPool: Pool | undefined;
  txQueue: Promise<unknown> | undefined;
};

function isLocalHostUrl(connectionString: string): boolean {
  try {
    const parsed = new URL(connectionString);
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1'
    );
  } catch {
    return true;
  }
}

function serializeClientQueries(client: PoolClient): void {
  const patchedFlag = Symbol.for('dz.pgClientSerialized');
  const holder = client as unknown as Record<symbol, boolean>;
  if (holder[patchedFlag]) return;
  holder[patchedFlag] = true;

  const rawQuery = client.query.bind(client) as (
    ...args: unknown[]
  ) => Promise<unknown>;
  let queryChain: Promise<unknown> = Promise.resolve();

  (client as unknown as { query: (...args: unknown[]) => unknown }).query = (
    ...args: unknown[]
  ) => {
    if (typeof args[args.length - 1] === 'function') {
      return rawQuery(...args);
    }
    const next = queryChain.then(() => rawQuery(...args));
    queryChain = next.catch(() => undefined);
    return next;
  };
}

function createPrismaBundle(): { prisma: PrismaClient; pool: Pool } {
  const connectionString = process.env.DATABASE_URL || DEFAULT_DB_URL;
  const configuredMax = process.env.PG_POOL_MAX
    ? Math.max(1, Number(process.env.PG_POOL_MAX) || 1)
    : isLocalHostUrl(connectionString)
      ? 1
      : 10;

  const pool = new Pool({
    connectionString,
    max: configuredMax,
    idleTimeoutMillis: 15000,
    connectionTimeoutMillis: 10000,
  });

  pool.on('connect', (client) => {
    serializeClientQueries(client);
  });

  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });
  return { prisma, pool };
}

export function getPrismaClient(): PrismaClient {
  if (!globalForPrisma.prisma) {
    const bundle = createPrismaBundle();
    globalForPrisma.prisma = bundle.prisma;
    globalForPrisma.pgPool = bundle.pool;
  }
  return globalForPrisma.prisma;
}

export async function closePrismaBundle(): Promise<void> {
  if (globalForPrisma.prisma) {
    await globalForPrisma.prisma.$disconnect();
    globalForPrisma.prisma = undefined;
  }
  if (globalForPrisma.pgPool) {
    await globalForPrisma.pgPool.end();
    globalForPrisma.pgPool = undefined;
  }
}

/**
 * Runs an interactive Prisma transaction.
 * Chaining onto `txQueue` prevents interactive transactions from interleaving
 * on single-connection local PGlite sockets while preserving full PostgreSQL ACID guarantees.
 */
export async function runDbTransaction<T>(
  fn: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  const prisma = getPrismaClient();
  const previous = globalForPrisma.txQueue ?? Promise.resolve();

  let releaseQueue!: () => void;
  const currentGate = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  globalForPrisma.txQueue = previous.then(() => currentGate);

  await previous;
  try {
    return await prisma.$transaction(fn, {
      maxWait: 10000,
      timeout: 15000,
    });
  } finally {
    releaseQueue();
  }
}

/**
 * Runs a user-scoped state-mutating transaction protected by both a PostgreSQL
 * transaction-scoped advisory lock and a `SELECT ... FOR UPDATE` row lock on `User`.
 * Guarantees strict serialization across concurrent requests even across multiple server instances.
 */
export async function runUserMutationTransaction<T>(
  userId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  return runDbTransaction(async (tx) => {
    const lockKey = `dz:user:${userId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    return fn(tx);
  });
}
