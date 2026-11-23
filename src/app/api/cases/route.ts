import { NextRequest, NextResponse } from 'next/server';
import { APP_CONFIG, assertDemoModeActive } from '@/lib/config';
import { getCasesCatalog } from '@/lib/repositories/case-repository';
import { enforceRateLimitResponse, getClientIp } from '@/lib/security';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  assertDemoModeActive();

  const rl = enforceRateLimitResponse({
    scope: 'cases-catalog',
    subject: getClientIp(req),
    limit: 120,
    windowMs: 60_000,
  });
  if (rl) return rl;

  const cases = await getCasesCatalog();
  return NextResponse.json({
    demoMode: APP_CONFIG.demoMode,
    count: cases.length,
    cases,
  });
}
