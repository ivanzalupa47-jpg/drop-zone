import { NextRequest, NextResponse } from 'next/server';
import { APP_CONFIG } from '@/lib/config';
import {
  loadVerifiedDemoSessionUser,
  precheckMutatingSessionAndRateLimit,
} from '@/lib/auth-session';
import { runUserMutationTransaction } from '@/lib/prisma';
import {
  MAX_JSON_BODY_BYTES,
  guardStateMutatingRequest,
  readBoundedBodyText,
} from '@/lib/security';
import {
  parseIdempotencyKey,
  withIdempotency,
} from '@/lib/server-game-engine';

export const dynamic = 'force-dynamic';

const ALLOWED_DEMO_PACKS = new Set([1500, 2500, 10000]);
const MAX_DEMO_BALANCE = 250_000;
const ALLOWED_BODY_KEYS = new Set(['amount']);
const RATE_LIMIT_CONFIG = {
  scope: 'demo-refill',
  limit: 15,
  windowMs: 60_000,
} as const;

interface RefillBody {
  amount?: unknown;
}

export async function POST(req: NextRequest) {
  const guardError = guardStateMutatingRequest(req);
  if (guardError) return guardError;

  const preAuth = precheckMutatingSessionAndRateLimit(req, RATE_LIMIT_CONFIG);
  if (!preAuth.ok) return preAuth.response;

  const idemParsed = parseIdempotencyKey(req);
  if (!idemParsed.ok) return idemParsed.response;

  const bodyRes = await readBoundedBodyText(req, MAX_JSON_BODY_BYTES);
  if (!bodyRes.ok) return bodyRes.response;

  let requestedAmount: number = APP_CONFIG.freeRefillAmount;
  const rawText = bodyRes.text;

  if (rawText.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return NextResponse.json(
        { error: 'INVALID_JSON', message: 'Некорректный формат JSON' },
        { status: 400 }
      );
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return NextResponse.json(
        { error: 'INVALID_PAYLOAD', message: 'Ожидается JSON-объект' },
        { status: 400 }
      );
    }

    for (const k of Object.keys(parsed)) {
      if (!ALLOWED_BODY_KEYS.has(k)) {
        return NextResponse.json(
          {
            error: 'UNEXPECTED_BODY_FIELDS',
            message: `Недопустимое поле в запросе пополнения: ${k}`,
          },
          { status: 400 }
        );
      }
    }

    const body = parsed as RefillBody;
    if (body.amount !== undefined) {
      if (typeof body.amount !== 'number' || !Number.isInteger(body.amount)) {
        return NextResponse.json(
          {
            error: 'INVALID_DEMO_PACK',
            message:
              'Допустимы только стандартные целочисленные демо-пакеты: 1500, 2500 или 10000 DZ',
          },
          { status: 400 }
        );
      }
      requestedAmount = body.amount;
    }
  }

  if (!ALLOWED_DEMO_PACKS.has(requestedAmount)) {
    return NextResponse.json(
      {
        error: 'INVALID_DEMO_PACK',
        message:
          'Допустимы только стандартные демо-пакеты: 1500, 2500 или 10000 DZ',
      },
      { status: 400 }
    );
  }

  const auth = await loadVerifiedDemoSessionUser(
    req,
    preAuth.tokenHash,
    RATE_LIMIT_CONFIG
  );
  if (!auth.ok) return auth.response;

  const { user } = auth;

  const txResult = await runUserMutationTransaction(user.id, async (tx) =>
    withIdempotency(tx, {
      userId: user.id,
      key: idemParsed.key,
      action: `DEMO_REFILL:${requestedAmount}`,
      execute: async () => {
        const current = await tx.user.findUniqueOrThrow({
          where: { id: user.id },
          select: { demoBalance: true },
        });

        const nextBalance = Math.min(
          MAX_DEMO_BALANCE,
          current.demoBalance + requestedAmount
        );
        const added = nextBalance - current.demoBalance;

        const updated = await tx.user.update({
          where: { id: user.id },
          data: { demoBalance: nextBalance },
          select: { demoBalance: true },
        });

        return {
          statusCode: 200,
          body: {
            added,
            demoBalance: updated.demoBalance,
            maxBalanceReached: added === 0,
          },
        };
      },
    })
  );

  return NextResponse.json(
    { ...txResult.body, replayed: txResult.replayed },
    { status: txResult.statusCode }
  );
}
