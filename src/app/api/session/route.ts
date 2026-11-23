import { NextRequest, NextResponse } from 'next/server';
import { InventoryStatus } from '@prisma/client';
import { APP_CONFIG, assertDemoModeActive } from '@/lib/config';
import {
  attachSessionCookie,
  clearSessionCookie,
  getOrCreateDemoUser,
  resolveCookieSecurity,
  revokeDemoSession,
} from '@/lib/auth-session';
import { getPrismaClient } from '@/lib/prisma';
import {
  MAX_JSON_BODY_BYTES,
  checkContentLengthHeader,
  enforceRateLimitResponse,
  getClientIp,
  guardStateMutatingRequest,
} from '@/lib/security';
import { serializeInventoryItem, serializeLiveDrop } from '@/lib/serializers';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  assertDemoModeActive();

  const rl = enforceRateLimitResponse({
    scope: 'session-read',
    subject: getClientIp(req),
    limit: 120,
    windowMs: 60_000,
  });
  if (rl) return rl;

  const sessionRes = await getOrCreateDemoUser(req);
  if (!sessionRes.ok) {
    return sessionRes.response;
  }

  const { user, cookieToSet } = sessionRes.auth;
  const prisma = getPrismaClient();

  const inventoryRows = await prisma.inventoryItem.findMany({
    where: {
      userId: user.id,
      status: InventoryStatus.IN_INVENTORY,
    },
    include: { skin: true },
    orderBy: { obtainedAt: 'desc' },
  });

  const recentDrops = await prisma.dropLog.findMany({
    take: 12,
    orderBy: { createdAt: 'desc' },
    include: {
      user: { select: { username: true } },
      caseBox: { select: { title: true } },
      skin: true,
    },
  });

  const response = NextResponse.json({
    demoMode: APP_CONFIG.demoMode,
    user: {
      id: user.id,
      username: user.username,
      demoBalance: user.demoBalance,
      casesOpened: user.casesOpened,
      upgradesTried: user.upgradesTried,
    },
    inventory: inventoryRows.map(serializeInventoryItem),
    liveDrops: recentDrops.map(serializeLiveDrop),
  });

  return attachSessionCookie(response, cookieToSet);
}

export async function DELETE(req: NextRequest) {
  const guardError = guardStateMutatingRequest(req);
  if (guardError) return guardError;

  const lenError = checkContentLengthHeader(req, MAX_JSON_BODY_BYTES);
  if (lenError) return lenError;

  const rl = enforceRateLimitResponse({
    scope: 'session-revoke',
    subject: getClientIp(req),
    limit: 20,
    windowMs: 60_000,
  });
  if (rl) return rl;

  const revoked = await revokeDemoSession(req);
  const res = NextResponse.json({
    revoked,
    message: revoked
      ? 'Демо-сессия успешно отозвана'
      : 'Активная демо-сессия не найдена',
  });

  return clearSessionCookie(res, resolveCookieSecurity(req));
}
