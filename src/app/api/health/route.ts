import { NextRequest, NextResponse } from 'next/server';
import { APP_CONFIG, assertDemoModeActive } from '@/lib/config';
import { getPrismaClient } from '@/lib/prisma';
import { enforceRateLimitResponse, getClientIp } from '@/lib/security';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  assertDemoModeActive();

  const rl = enforceRateLimitResponse({
    scope: 'health',
    subject: getClientIp(req),
    limit: 120,
    windowMs: 60_000,
  });
  if (rl) return rl;

  let databaseConnected = false;
  let casesCount = 0;

  try {
    const prisma = getPrismaClient();
    await prisma.$queryRaw`SELECT 1`;
    casesCount = await prisma.case.count();
    databaseConnected = true;
  } catch (err) {
    console.error(
      '[health] PostgreSQL check failed:',
      err instanceof Error ? err.message : 'unknown error'
    );
  }

  return NextResponse.json(
    {
      status: databaseConnected ? 'ok' : 'degraded',
      app: APP_CONFIG.appName,
      demoMode: APP_CONFIG.demoMode,
      realPaymentsEnabled: false,
      databaseProvider: 'postgresql',
      databaseConnected,
      casesCount,
      orm: 'prisma',
      timestamp: new Date().toISOString(),
    },
    { status: databaseConnected ? 200 : 503 }
  );
}
