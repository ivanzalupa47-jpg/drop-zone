import { NextRequest, NextResponse } from 'next/server';
import { InventoryStatus } from '@prisma/client';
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

const RATE_LIMIT_CONFIG = {
  scope: 'demo-reset',
  limit: 10,
  windowMs: 60_000,
} as const;

export async function POST(req: NextRequest) {
  const guardError = guardStateMutatingRequest(req);
  if (guardError) return guardError;

  const preAuth = precheckMutatingSessionAndRateLimit(req, RATE_LIMIT_CONFIG);
  if (!preAuth.ok) return preAuth.response;

  const idemParsed = parseIdempotencyKey(req);
  if (!idemParsed.ok) return idemParsed.response;

  const bodyRes = await readBoundedBodyText(req, MAX_JSON_BODY_BYTES);
  if (!bodyRes.ok) return bodyRes.response;

  const rawText = bodyRes.text;
  if (rawText.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed) ||
        Object.keys(parsed).length > 0
      ) {
        return NextResponse.json(
          {
            error: 'UNEXPECTED_BODY_FIELDS',
            message: 'Запрос сброса демо-прогресса не принимает параметров',
          },
          { status: 400 }
        );
      }
    } catch {
      return NextResponse.json(
        { error: 'INVALID_JSON', message: 'Некорректный формат JSON' },
        { status: 400 }
      );
    }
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
      action: 'DEMO_RESET',
      execute: async () => {
        await tx.inventoryItem.updateMany({
          where: {
            userId: user.id,
            status: InventoryStatus.IN_INVENTORY,
          },
          data: {
            status: InventoryStatus.SOLD_DEMO,
          },
        });

        const resetUser = await tx.user.update({
          where: { id: user.id },
          data: {
            demoBalance: APP_CONFIG.initialDemoBalance,
            casesOpened: 0,
            upgradesTried: 0,
          },
          select: {
            demoBalance: true,
            casesOpened: true,
            upgradesTried: true,
          },
        });

        return {
          statusCode: 200,
          body: {
            demoBalance: resetUser.demoBalance,
            casesOpened: resetUser.casesOpened,
            upgradesTried: resetUser.upgradesTried,
            inventory: [],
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
