import { NextRequest, NextResponse } from 'next/server';
import { InventoryStatus } from '@prisma/client';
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
  cryptoRandomUnit,
  parseIdempotencyKey,
  withIdempotency,
} from '@/lib/server-game-engine';
import { serializeInventoryItem, serializeSkin } from '@/lib/serializers';

export const dynamic = 'force-dynamic';

const INSTANCE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SKIN_SLUG_RE = /^[a-z0-9-]{1,96}$/;
const ALLOWED_BODY_KEYS = new Set(['instanceId', 'targetSkinSlug']);
const RATE_LIMIT_CONFIG = {
  scope: 'upgrade',
  limit: 60,
  windowMs: 60_000,
} as const;

interface UpgradeRequestBody {
  instanceId?: unknown;
  targetSkinSlug?: unknown;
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

  let payload: UpgradeRequestBody;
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
            message: `Недопустимое поле в запросе апгрейда: ${k}`,
          },
          { status: 400 }
        );
      }
    }
    payload = raw as UpgradeRequestBody;
  } catch {
    return NextResponse.json(
      { error: 'INVALID_JSON', message: 'Некорректный формат JSON' },
      { status: 400 }
    );
  }

  const instanceId =
    typeof payload.instanceId === 'string' ? payload.instanceId.trim() : '';
  const targetSkinSlug =
    typeof payload.targetSkinSlug === 'string'
      ? payload.targetSkinSlug.trim()
      : '';

  if (
    !INSTANCE_ID_RE.test(instanceId) ||
    !SKIN_SLUG_RE.test(targetSkinSlug)
  ) {
    return NextResponse.json(
      {
        error: 'INVALID_PAYLOAD',
        message: 'Необходимо указать корректные instanceId и targetSkinSlug',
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
      action: `UPGRADE:${instanceId}:${targetSkinSlug}`,
      execute: async () => {
        const sourceItem = await tx.inventoryItem.findFirst({
          where: {
            id: instanceId,
            userId: user.id,
            status: InventoryStatus.IN_INVENTORY,
          },
          include: { skin: true },
        });

        if (!sourceItem) {
          return {
            statusCode: 409,
            body: {
              error: 'SOURCE_ITEM_UNAVAILABLE',
              message: 'Исходный предмет не найден или уже использован',
            },
          };
        }

        const targetSkin = await tx.skin.findUnique({
          where: { slug: targetSkinSlug },
        });

        if (!targetSkin) {
          return {
            statusCode: 404,
            body: {
              error: 'TARGET_SKIN_NOT_FOUND',
              message: 'Целевой скин не найден в базе данных',
            },
          };
        }

        if (targetSkin.demoValue < sourceItem.skin.demoValue + 40) {
          return {
            statusCode: 400,
            body: {
              error: 'INVALID_TARGET_VALUE',
              message:
                'Целевой скин должен стоить минимум на 40 DZ дороже исходного',
            },
          };
        }

        const consumed = await tx.inventoryItem.updateMany({
          where: {
            id: sourceItem.id,
            userId: user.id,
            status: InventoryStatus.IN_INVENTORY,
          },
          data: {
            status: InventoryStatus.UPGRADED,
          },
        });

        if (consumed.count === 0) {
          return {
            statusCode: 409,
            body: {
              error: 'ALREADY_CONSUMED',
              message: 'Предмет уже использован в другом запросе',
            },
          };
        }

        const rawChance =
          (sourceItem.skin.demoValue / targetSkin.demoValue) * 92;
        const chancePercent = Number(
          Math.min(80, Math.max(5, rawChance)).toFixed(1)
        );
        const rawRoll = cryptoRandomUnit() * 100;
        const succeeded = rawRoll < chancePercent;
        const roll = Number(rawRoll.toFixed(4));

        await tx.upgradeLog.create({
          data: {
            userId: user.id,
            sourceValue: sourceItem.skin.demoValue,
            targetValue: targetSkin.demoValue,
            chance: chancePercent,
            roll,
            succeeded,
          },
        });

        const updatedUser = await tx.user.update({
          where: { id: user.id },
          data: {
            upgradesTried: { increment: 1 },
          },
          select: {
            demoBalance: true,
            upgradesTried: true,
          },
        });

        let wonEntry = null;

        if (succeeded) {
          const floatValue = Number(
            (0.008 + cryptoRandomUnit() * 0.09).toFixed(4)
          );
          const created = await tx.inventoryItem.create({
            data: {
              userId: user.id,
              skinId: targetSkin.id,
              floatValue,
              status: InventoryStatus.IN_INVENTORY,
              source: 'UPGRADE',
              caseTitle: 'АПГРЕЙД',
            },
            include: { skin: true },
          });
          wonEntry = serializeInventoryItem(created);
        }

        return {
          statusCode: 200,
          body: {
            succeeded,
            chancePercent,
            roll,
            consumedInstanceId: sourceItem.id,
            targetSkin: serializeSkin(targetSkin),
            wonEntry,
            demoBalance: updatedUser.demoBalance,
            upgradesTried: updatedUser.upgradesTried,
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
