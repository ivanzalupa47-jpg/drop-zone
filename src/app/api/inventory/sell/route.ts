import { NextRequest, NextResponse } from 'next/server';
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

const INSTANCE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_BODY_KEYS = new Set(['instanceId', 'sellAll']);
const RATE_LIMIT_CONFIG = {
  scope: 'inventory-sell',
  limit: 60,
  windowMs: 60_000,
} as const;

interface SellRequestBody {
  instanceId?: unknown;
  sellAll?: unknown;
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

  let payload: SellRequestBody;
  try {
    const raw = JSON.parse(bodyRes.text) as unknown;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return NextResponse.json(
        { error: 'INVALID_PAYLOAD', message: 'Ожидается JSON-объект' },
        { status: 400 }
      );
    }
    for (const k of Object.keys(raw)) {
      if (!ALLOWED_BODY_KEYS.has(k)) {
        return NextResponse.json(
          {
            error: 'UNEXPECTED_BODY_FIELDS',
            message: `Недопустимое поле в запросе продажи: ${k}`,
          },
          { status: 400 }
        );
      }
    }
    payload = raw as SellRequestBody;
  } catch {
    return NextResponse.json(
      { error: 'INVALID_JSON', message: 'Некорректный формат JSON' },
      { status: 400 }
    );
  }

  if (
    payload.sellAll !== undefined &&
    typeof payload.sellAll !== 'boolean'
  ) {
    return NextResponse.json(
      {
        error: 'INVALID_PAYLOAD',
        message: 'Поле sellAll должно быть логическим значением',
      },
      { status: 400 }
    );
  }

  const sellAll = payload.sellAll === true;
  const hasInstanceId =
    payload.instanceId !== undefined && payload.instanceId !== null;
  const instanceId =
    typeof payload.instanceId === 'string' ? payload.instanceId.trim() : '';

  if (sellAll && hasInstanceId) {
    return NextResponse.json(
      {
        error: 'AMBIGUOUS_SELL_PAYLOAD',
        message: 'Нельзя одновременно передавать sellAll: true и instanceId',
      },
      { status: 400 }
    );
  }

  if (!sellAll && !INSTANCE_ID_RE.test(instanceId)) {
    return NextResponse.json(
      {
        error: 'INVALID_PAYLOAD',
        message:
          'Укажите корректный instanceId предмета или флаг sellAll: true',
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
      action: sellAll ? 'SELL_ALL' : `SELL_ITEM:${instanceId}`,
      execute: async () => {
        if (sellAll) {
          // Atomic UPDATE ... RETURNING guarantees we only credit exact rows transitioned in this transaction
          const soldRows = await tx.$queryRaw<
            Array<{ id: string; demoValue: number }>
          >`
            WITH sold AS (
              UPDATE "InventoryItem"
              SET "status" = 'SOLD_DEMO'::"InventoryStatus"
              WHERE "userId" = ${user.id}
                AND "status" = 'IN_INVENTORY'::"InventoryStatus"
              RETURNING "id", "skinId"
            )
            SELECT sold."id", s."demoValue"
            FROM sold
            INNER JOIN "Skin" s ON s."id" = sold."skinId"
          `;

          if (soldRows.length === 0) {
            const currentUser = await tx.user.findUniqueOrThrow({
              where: { id: user.id },
              select: { demoBalance: true },
            });
            return {
              statusCode: 200,
              body: {
                soldCount: 0,
                creditedAmount: 0,
                soldIds: [] as string[],
                demoBalance: currentUser.demoBalance,
              },
            };
          }

          const totalCredit = soldRows.reduce(
            (sum, row) => sum + Number(row.demoValue),
            0
          );
          const ids = soldRows.map((row) => row.id);

          const updatedUser = await tx.user.update({
            where: { id: user.id },
            data: {
              demoBalance: { increment: totalCredit },
            },
            select: { demoBalance: true },
          });

          return {
            statusCode: 200,
            body: {
              soldCount: soldRows.length,
              creditedAmount: totalCredit,
              soldIds: ids,
              demoBalance: updatedUser.demoBalance,
            },
          };
        }

        const soldSingle = await tx.$queryRaw<
          Array<{ id: string; demoValue: number }>
        >`
          WITH sold AS (
            UPDATE "InventoryItem"
            SET "status" = 'SOLD_DEMO'::"InventoryStatus"
            WHERE "id" = ${instanceId}
              AND "userId" = ${user.id}
              AND "status" = 'IN_INVENTORY'::"InventoryStatus"
            RETURNING "id", "skinId"
          )
          SELECT sold."id", s."demoValue"
          FROM sold
          INNER JOIN "Skin" s ON s."id" = sold."skinId"
        `;

        if (soldSingle.length === 0) {
          return {
            statusCode: 409,
            body: {
              error: 'ITEM_NOT_AVAILABLE',
              message: 'Предмет не найден в инвентаре или уже продан',
            },
          };
        }

        const credit = Number(soldSingle[0].demoValue);
        const updatedUser = await tx.user.update({
          where: { id: user.id },
          data: {
            demoBalance: { increment: credit },
          },
          select: { demoBalance: true },
        });

        return {
          statusCode: 200,
          body: {
            soldCount: 1,
            creditedAmount: credit,
            soldIds: [soldSingle[0].id],
            demoBalance: updatedUser.demoBalance,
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
