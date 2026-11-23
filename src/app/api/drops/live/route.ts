import { NextRequest, NextResponse } from 'next/server';
import { assertDemoModeActive } from '@/lib/config';
import { getPrismaClient } from '@/lib/prisma';
import { enforceRateLimitResponse, getClientIp } from '@/lib/security';
import { serializeLiveDrop } from '@/lib/serializers';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  assertDemoModeActive();

  const rl = enforceRateLimitResponse({
    scope: 'live-drops',
    subject: getClientIp(req),
    limit: 120,
    windowMs: 60_000,
  });
  if (rl) return rl;

  const prisma = getPrismaClient();

  const recentDrops = await prisma.dropLog.findMany({
    take: 12,
    orderBy: { createdAt: 'desc' },
    include: {
      user: { select: { username: true } },
      caseBox: { select: { title: true } },
      skin: true,
    },
  });

  return NextResponse.json({
    drops: recentDrops.map(serializeLiveDrop),
  });
}
