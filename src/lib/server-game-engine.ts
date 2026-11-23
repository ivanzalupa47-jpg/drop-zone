import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { Prisma, Skin } from '@prisma/client';
import { serializeSkin } from '@/lib/serializers';
import { SkinItem } from '@/types';

const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Cryptographically uniform float in [0, 1) using 48 bits of OS CSPRNG entropy.
 */
export function cryptoRandomUnit(): number {
  const bytes = crypto.randomBytes(6);
  const int48 =
    bytes[0] * 2 ** 40 +
    bytes[1] * 2 ** 32 +
    bytes[2] * 2 ** 24 +
    bytes[3] * 2 ** 16 +
    bytes[4] * 2 ** 8 +
    bytes[5];
  return int48 / 2 ** 48;
}

export function pickWeightedDbSkin(
  entries: Array<{ dropChance: number; skin: Skin }>
): Skin {
  const positiveEntries = entries.filter(
    (entry) => Number.isFinite(entry.dropChance) && entry.dropChance > 0
  );
  if (positiveEntries.length === 0) {
    throw new Error('Case has no valid items with positive dropChance');
  }

  const totalWeight = positiveEntries.reduce(
    (sum, item) => sum + item.dropChance,
    0
  );
  if (!Number.isFinite(totalWeight) || totalWeight <= 0) {
    throw new Error('Invalid total case drop weight');
  }

  let cursor = cryptoRandomUnit() * totalWeight;

  for (const item of positiveEntries) {
    cursor -= item.dropChance;
    if (cursor < 0) {
      return item.skin;
    }
  }

  return positiveEntries[positiveEntries.length - 1].skin;
}

export interface ServerCaseSpinResult {
  winnerSkin: Skin;
  floatValue: number;
  rollHash: string;
  reel: SkinItem[];
  winnerIndex: number;
}

export function generateServerCaseSpin(
  caseSlug: string,
  userId: string,
  entries: Array<{ dropChance: number; skin: Skin }>,
  reelLength = 48,
  winnerIndex = 37
): ServerCaseSpinResult {
  const serverSeed = crypto.randomBytes(16).toString('hex');
  const winnerSkin = pickWeightedDbSkin(entries);
  const floatValue = Number((0.005 + cryptoRandomUnit() * 0.14).toFixed(4));

  const hmac = crypto
    .createHmac('sha256', serverSeed)
    .update(`${caseSlug}:${userId}:${winnerSkin.slug}:${floatValue}`)
    .digest('hex')
    .slice(0, 24);

  const rollHash = `dz_sha256_${hmac}`;

  const reel: SkinItem[] = [];
  for (let i = 0; i < reelLength; i += 1) {
    if (i === winnerIndex) {
      reel.push(serializeSkin(winnerSkin));
    } else {
      reel.push(serializeSkin(pickWeightedDbSkin(entries)));
    }
  }

  return {
    winnerSkin,
    floatValue,
    rollHash,
    reel,
    winnerIndex,
  };
}

export type ParsedIdempotencyKey =
  | { ok: true; key: string | null }
  | { ok: false; response: NextResponse };

export function parseIdempotencyKey(req: NextRequest): ParsedIdempotencyKey {
  const rawHeader = req.headers.get('idempotency-key');
  if (rawHeader === null) {
    return { ok: true, key: null };
  }

  const trimmed = rawHeader.trim();
  if (!IDEMPOTENCY_KEY_RE.test(trimmed)) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: 'INVALID_IDEMPOTENCY_KEY',
          message:
            'Некорректный заголовок Idempotency-Key (допустимо 1–128 символов: латиница, цифры, ., _, :, -)',
        },
        { status: 400 }
      ),
    };
  }

  return { ok: true, key: trimmed };
}

/**
 * Executes a state-changing operation with PostgreSQL advisory-locked idempotency:
 * - Enforces cross-action conflict detection (`409 IDEMPOTENCY_KEY_CONFLICT`) for active records.
 * - Automatically evicts expired records (`expiresAt <= now`) so keys obey a bounded 24h TTL.
 * - Persists ONLY successful `2xx` responses so transient `4xx` business errors
 *   (e.g. `400 INSUFFICIENT_DEMO_BALANCE`) never permanently poison a retry key,
 *   while guaranteeing 100% deterministic replay of succeeded operations.
 */
export async function withIdempotency(
  tx: Prisma.TransactionClient,
  params: {
    userId: string;
    key: string | null;
    action: string;
    ttlMs?: number;
    now?: Date;
    execute: () => Promise<{
      statusCode: number;
      body: Record<string, unknown>;
    }>;
  }
): Promise<{
  statusCode: number;
  body: Record<string, unknown>;
  replayed: boolean;
}> {
  const {
    userId,
    key,
    action,
    ttlMs = IDEMPOTENCY_TTL_MS,
    now = new Date(),
    execute,
  } = params;

  if (key) {
    const idemLockKey = `dz:idem:${userId}:${key}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${idemLockKey}))`;

    const existing = await tx.idempotencyRecord.findUnique({
      where: {
        userId_key: {
          userId,
          key,
        },
      },
    });

    if (existing) {
      if (existing.expiresAt <= now) {
        await tx.idempotencyRecord.delete({
          where: { id: existing.id },
        });
      } else {
        if (existing.action !== action) {
          return {
            statusCode: 409,
            body: {
              error: 'IDEMPOTENCY_KEY_CONFLICT',
              message:
                'Этот Idempotency-Key уже был использован для другой операции или параметров',
            },
            replayed: false,
          };
        }

        return {
          statusCode: existing.statusCode,
          body: JSON.parse(existing.responseJson) as Record<string, unknown>,
          replayed: true,
        };
      }
    }
  }

  const { statusCode, body } = await execute();

  if (key && statusCode >= 200 && statusCode < 300) {
    const expiresAt = new Date(now.getTime() + ttlMs);
    await tx.idempotencyRecord.create({
      data: {
        userId,
        key,
        action,
        statusCode,
        responseJson: JSON.stringify(body),
        expiresAt,
      },
    });
  }

  return { statusCode, body, replayed: false };
}
