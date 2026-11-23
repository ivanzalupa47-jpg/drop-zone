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
  generateServerCaseSpin,
  parseIdempotencyKey,
  withIdempotency,
} from '@/lib/server-game-engine';
import { serializeInventoryItem, serializeLiveDrop } from '@/lib/serializers';

export const dynamic = 'force-dynamic';

const CASE_SLUG_RE = /^[a-z0-9-]{1,64}$/;
const RATE_LIMIT_CONFIG = {
  scope: 'case-open',
  limit: 60,
  windowMs: 60_000,
} as const;

interface RouteContext {
  params: Promise<{
    slug: string;
  }>;
}

export async function POST(req: NextRequest, { params }: RouteContext) {
  const guardError = guardStateMutatingRequest(req);
  if (guardError) return guardError;

  const preAuth = precheckMutatingSessionAndRateLimit(req, RATE_LIMIT_CONFIG);
  if (!preAuth.ok) return preAuth.response;

  const resolvedParams = await params;
  const slug = resolvedParams.slug?.trim() ?? '';
  if (!CASE_SLUG_RE.test(slug)) {
    return NextResponse.json(
      {
        error: 'INVALID_CASE_SLUG',
        message: 'Некорректный идентификатор кейса',
      },
      { status: 400 }
    );
  }

  const idemParsed = parseIdempotencyKey(req);
  if (!idemParsed.ok) return idemParsed.response;

  const bodyRes = await readBoundedBodyText(req, MAX_JSON_BODY_BYTES);
  if (!bodyRes.ok) return bodyRes.response;

  const rawBody = bodyRes.text;
  if (rawBody.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed) ||
        Object.keys(parsed).length > 0
      ) {
        return NextResponse.json(
          {
            error: 'UNEXPECTED_BODY_FIELDS',
            message:
              'Клиентские параметры открытия кейса не принимаются — расчёт выполняется строго на сервере',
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
      action: `OPEN_CASE:${slug}`,
      execute: async () => {
        const dbCase = await tx.case.findUnique({
          where: { slug },
          include: {
            items: {
              include: { skin: true },
            },
          },
        });

        if (!dbCase || dbCase.items.length === 0) {
          return {
            statusCode: 404,
            body: {
              error: 'CASE_NOT_FOUND',
              message: 'Кейс не найден в базе данных',
            },
          };
        }

        const deducted = await tx.user.updateMany({
          where: {
            id: user.id,
            demoBalance: { gte: dbCase.demoPrice },
          },
          data: {
            demoBalance: { decrement: dbCase.demoPrice },
            casesOpened: { increment: 1 },
          },
        });

        if (deducted.count === 0) {
          const freshUser = await tx.user.findUnique({
            where: { id: user.id },
            select: { demoBalance: true },
          });
          return {
            statusCode: 400,
            body: {
              error: 'INSUFFICIENT_DEMO_BALANCE',
              message: 'Недостаточно демо-кредитов DZ на сервере',
              demoBalance: freshUser?.demoBalance ?? 0,
            },
          };
        }

        const spin = generateServerCaseSpin(slug, user.id, dbCase.items);

        const createdItem = await tx.inventoryItem.create({
          data: {
            userId: user.id,
            skinId: spin.winnerSkin.id,
            floatValue: spin.floatValue,
            status: InventoryStatus.IN_INVENTORY,
            source: 'CASE',
            caseTitle: dbCase.title,
          },
          include: { skin: true },
        });

        const dropLog = await tx.dropLog.create({
          data: {
            userId: user.id,
            caseId: dbCase.id,
            skinId: spin.winnerSkin.id,
            rollSeed: spin.rollHash,
          },
          include: {
            user: { select: { username: true } },
            caseBox: { select: { title: true } },
            skin: true,
          },
        });

        const updatedUser = await tx.user.findUniqueOrThrow({
          where: { id: user.id },
          select: {
            demoBalance: true,
            casesOpened: true,
          },
        });

        return {
          statusCode: 200,
          body: {
            demoBalance: updatedUser.demoBalance,
            casesOpened: updatedUser.casesOpened,
            entry: serializeInventoryItem(createdItem),
            rollHash: spin.rollHash,
            reel: spin.reel,
            winnerIndex: spin.winnerIndex,
            liveDrop: serializeLiveDrop(dropLog),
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
