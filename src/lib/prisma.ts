import { AsyncLocalStorage } from 'node:async_hooks';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool, PoolClient } from 'pg';

export const DEFAULT_DB_URL =
  'postgresql://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable';

interface ActiveTransactionStore {
  tx: Prisma.TransactionClient;
  lockedUserIds: Set<string>;
}

const activeTxStorage = new AsyncLocalStorage<ActiveTransactionStore>();

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
  pgPool: Pool | undefined;
  pgPoolMax: number | undefined;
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

function createPrismaBundle(): {
  prisma: PrismaClient;
  pool: Pool;
  poolMax: number;
} {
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
    connectionTimeoutMillis: 30000,
  });

  pool.on('connect', (client) => {
    serializeClientQueries(client);
  });

  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });
  return { prisma, pool, poolMax: configuredMax };
}

export function getPrismaClient(): PrismaClient {
  if (!globalForPrisma.prisma) {
    const bundle = createPrismaBundle();
    globalForPrisma.prisma = bundle.prisma;
    globalForPrisma.pgPool = bundle.pool;
    globalForPrisma.pgPoolMax = bundle.poolMax;
  }
  return globalForPrisma.prisma;
}

export function getPrismaPoolMax(): number {
  getPrismaClient();
  return globalForPrisma.pgPoolMax ?? 1;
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
  globalForPrisma.pgPoolMax = undefined;
}

/**
 * Runs an interactive Prisma transaction WITHOUT any global cross-user queue (`txQueue`),
 * allowing transactions for distinct users to execute concurrently across pool connections.
 * Uses `AsyncLocalStorage` re-entrancy detection so nested calls reuse the active `TransactionClient`
 * instead of deadlocking when `PG_POOL_MAX=1` (local single-connection PGlite mode).
 */
export async function runDbTransaction<T>(
  fn: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  const existingStore = activeTxStorage.getStore();
  if (existingStore) {
    return fn(existingStore.tx);
  }

  const prisma = getPrismaClient();
  return prisma.$transaction(
    async (tx) => {
      const store: ActiveTransactionStore = {
        tx,
        lockedUserIds: new Set<string>(),
      };
      return activeTxStorage.run(store, () => fn(tx));
    },
    {
      maxWait: 30000,
      timeout: 30000,
    }
  );
}

/**
 * Runs a user-scoped state-mutating transaction protected by both a PostgreSQL
 * transaction-scoped advisory lock (`pg_advisory_xact_lock`) and a `SELECT ... FOR UPDATE`
 * row lock on `User`. Different `userId`s execute in parallel on multi-connection PostgreSQL,
 * while concurrent mutations for the same `userId` are strictly serialized at the database level.
 */
export async function runUserMutationTransaction<T>(
  userId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  return runDbTransaction(async (tx) => {
    const store = activeTxStorage.getStore();
    if (!store?.lockedUserIds.has(userId)) {
      const lockKey = `dz:user:${userId}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
      store?.lockedUserIds.add(userId);
    }
    return fn(tx);
  });
}
