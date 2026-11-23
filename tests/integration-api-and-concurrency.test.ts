import 'dotenv/config';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { GET as getHealth } from '../src/app/api/health/route';
import {
  DELETE as revokeSessionRoute,
  GET as getSessionRoute,
} from '../src/app/api/session/route';
import { POST as openCaseRoute } from '../src/app/api/cases/[slug]/open/route';
import { POST as sellInventoryRoute } from '../src/app/api/inventory/sell/route';
import { POST as upgradeRoute } from '../src/app/api/upgrade/route';
import { POST as refillRoute } from '../src/app/api/demo/refill/route';
import { POST as resetRoute } from '../src/app/api/demo/reset/route';
import {
  DEMO_SESSION_COOKIE,
  pruneExpiredSessionsAndIdempotency,
  verifySignedCookieValue,
} from '../src/lib/auth-session';
import {
  closePrismaBundle,
  getPrismaClient,
  runDbTransaction,
  runUserMutationTransaction,
} from '../src/lib/prisma';
import { resetRateLimitsForTests } from '../src/lib/security';

const BASE_ORIGIN = 'http://localhost:3000';

function extractCookieValue(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, 'Expected Set-Cookie header');
  const match = setCookieHeader.match(
    new RegExp(`${DEMO_SESSION_COOKIE}=([^;]+)`)
  );
  assert.ok(match, `Expected ${DEMO_SESSION_COOKIE} in Set-Cookie`);
  return match[1];
}

function makeRequest(
  urlPath: string,
  options: {
    method?: string;
    cookie?: string;
    origin?: string | null;
    idempotencyKey?: string;
    body?: unknown;
    rawBody?: string;
    ip?: string;
    extraHeaders?: Record<string, string>;
  } = {}
): NextRequest {
  const headers = new Headers({
    host: 'localhost:3000',
  });

  if (options.ip) {
    headers.set('x-forwarded-for', options.ip);
  }
  if (options.cookie) {
    headers.set('cookie', `${DEMO_SESSION_COOKIE}=${options.cookie}`);
  }
  if (options.origin !== null) {
    headers.set('origin', options.origin ?? BASE_ORIGIN);
  }
  if (options.idempotencyKey !== undefined) {
    headers.set('idempotency-key', options.idempotencyKey);
  }
  if (options.extraHeaders) {
    for (const [k, v] of Object.entries(options.extraHeaders)) {
      headers.set(k, v);
    }
  }

  let bodyInit: string | undefined;
  if (options.rawBody !== undefined) {
    headers.set('content-type', 'application/json');
    bodyInit = options.rawBody;
  } else if (options.body !== undefined) {
    headers.set('content-type', 'application/json');
    bodyInit = JSON.stringify(options.body);
  }

  return new NextRequest(`${BASE_ORIGIN}${urlPath}`, {
    method: options.method ?? 'GET',
    headers,
    body: bodyInit,
  });
}

async function createTestSession(ip = '10.0.0.1'): Promise<{
  cookie: string;
  userId: string;
  username: string;
  demoBalance: number;
}> {
  const res = await getSessionRoute(
    makeRequest('/api/session', { method: 'GET', origin: null, ip })
  );
  assert.equal(res.status, 200);
  const cookie = extractCookieValue(res.headers.get('set-cookie'));
  const data = (await res.json()) as {
    user: { id: string; username: string; demoBalance: number };
  };
  return {
    cookie,
    userId: data.user.id,
    username: data.user.username,
    demoBalance: data.user.demoBalance,
  };
}

test('Health check reports live PostgreSQL connection and DEMO_MODE=true', async () => {
  resetRateLimitsForTests();
  const res = await getHealth(
    makeRequest('/api/health', { method: 'GET', origin: null })
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.status, 'ok');
  assert.equal(body.demoMode, true);
  assert.equal(body.realPaymentsEnabled, false);
  assert.equal(body.databaseConnected, true);
  assert.equal(body.casesCount, 6);
});

test('Auth, CSRF protection, session expiry, and session revocation work end-to-end', async () => {
  resetRateLimitsForTests();
  const session = await createTestSession('10.0.1.1');
  assert.equal(session.demoBalance, 5000);

  // 1. Missing session cookie on POST -> 401 SESSION_REQUIRED
  const noCookieRes = await refillRoute(
    makeRequest('/api/demo/refill', {
      method: 'POST',
      body: { amount: 2500 },
    })
  );
  assert.equal(noCookieRes.status, 401);

  // 2. Tampered session cookie on POST -> 401 INVALID_SESSION_SIGNATURE
  const tamperedCookie = `${session.cookie.slice(0, -4)}ffff`;
  const badSigRes = await refillRoute(
    makeRequest('/api/demo/refill', {
      method: 'POST',
      cookie: tamperedCookie,
      body: { amount: 2500 },
    })
  );
  assert.equal(badSigRes.status, 401);

  // 3. Cross-site Origin on POST -> 403 CSRF_FORBIDDEN
  const csrfCrossOriginRes = await refillRoute(
    makeRequest('/api/demo/refill', {
      method: 'POST',
      cookie: session.cookie,
      origin: 'https://malicious.site',
      body: { amount: 2500 },
    })
  );
  assert.equal(csrfCrossOriginRes.status, 403);

  // 4. Missing Origin/Referer on POST -> 403 CSRF_FORBIDDEN
  const csrfMissingOriginRes = await refillRoute(
    makeRequest('/api/demo/refill', {
      method: 'POST',
      cookie: session.cookie,
      origin: null,
      body: { amount: 2500 },
    })
  );
  assert.equal(csrfMissingOriginRes.status, 403);

  // 5. Session expiration check
  const prisma = getPrismaClient();
  const tokenHash = verifySignedCookieValue(session.cookie);
  assert.ok(tokenHash);
  await prisma.demoSession.update({
    where: { tokenHash },
    data: { expiresAt: new Date(Date.now() - 60_000) },
  });

  const expiredRes = await refillRoute(
    makeRequest('/api/demo/refill', {
      method: 'POST',
      cookie: session.cookie,
      body: { amount: 2500 },
    })
  );
  assert.equal(expiredRes.status, 401);

  // Restore expiry, then test explicit DELETE /api/session revocation
  await prisma.demoSession.update({
    where: { tokenHash },
    data: { expiresAt: new Date(Date.now() + 3_600_000) },
  });

  const revokeRes = await revokeSessionRoute(
    makeRequest('/api/session', {
      method: 'DELETE',
      cookie: session.cookie,
    })
  );
  assert.equal(revokeRes.status, 200);
  const revokeBody = (await revokeRes.json()) as { revoked: boolean };
  assert.equal(revokeBody.revoked, true);

  const afterRevokeRes = await refillRoute(
    makeRequest('/api/demo/refill', {
      method: 'POST',
      cookie: session.cookie,
      body: { amount: 2500 },
    })
  );
  assert.equal(afterRevokeRes.status, 401);
});

test('[Finding #1] Rotating spoofed X-Forwarded-For headers CANNOT bypass GET /api/session IP rate limit', async () => {
  resetRateLimitsForTests();
  let blockedCount = 0;

  for (let i = 1; i <= 28; i += 1) {
    const res = await getSessionRoute(
      makeRequest('/api/session', {
        method: 'GET',
        origin: null,
        ip: `203.0.113.${i}`,
        extraHeaders: { 'x-real-ip': `198.51.100.${i}` },
      })
    );
    if (res.status === 429) {
      blockedCount += 1;
    }
  }

  assert.equal(
    blockedCount,
    3,
    'Requests 26..28 must hit 429 despite rotating spoofed X-Forwarded-For and X-Real-IP headers'
  );
});

test('[Finding #4] All POST endpoints reject >4096-byte payloads with 413 and rate-limit revoked cookies BEFORE DB hits', async () => {
  resetRateLimitsForTests();
  const session = await createTestSession();
  const oversizedJson = JSON.stringify({ pad: 'A'.repeat(4200) });

  const open413 = await openCaseRoute(
    makeRequest('/api/cases/cyber-strike/open', {
      method: 'POST',
      cookie: session.cookie,
      rawBody: oversizedJson,
      extraHeaders: { 'content-length': String(oversizedJson.length) },
    }),
    { params: Promise.resolve({ slug: 'cyber-strike' }) }
  );
  assert.equal(open413.status, 413);

  const sell413 = await sellInventoryRoute(
    makeRequest('/api/inventory/sell', {
      method: 'POST',
      cookie: session.cookie,
      rawBody: oversizedJson,
    })
  );
  assert.equal(sell413.status, 413);

  const upg413 = await upgradeRoute(
    makeRequest('/api/upgrade', {
      method: 'POST',
      cookie: session.cookie,
      rawBody: oversizedJson,
    })
  );
  assert.equal(upg413.status, 413);

  const refill413 = await refillRoute(
    makeRequest('/api/demo/refill', {
      method: 'POST',
      cookie: session.cookie,
      rawBody: oversizedJson,
    })
  );
  assert.equal(refill413.status, 413);

  const reset413 = await resetRoute(
    makeRequest('/api/demo/reset', {
      method: 'POST',
      cookie: session.cookie,
      rawBody: oversizedJson,
    })
  );
  assert.equal(reset413.status, 413);

  // Revoke session, reset rate limits, then spam POST /api/demo/refill with the revoked cookie:
  // must hit 429 on the 16th call BEFORE querying PostgreSQL!
  await revokeSessionRoute(
    makeRequest('/api/session', {
      method: 'DELETE',
      cookie: session.cookie,
    })
  );
  resetRateLimitsForTests();

  let status16 = 0;
  for (let i = 1; i <= 16; i += 1) {
    const res = await refillRoute(
      makeRequest('/api/demo/refill', {
        method: 'POST',
        cookie: session.cookie,
        body: { amount: 1500 },
      })
    );
    if (i <= 15) {
      assert.equal(res.status, 401);
    } else {
      status16 = res.status;
    }
  }
  assert.equal(
    status16,
    429,
    'Revoked cookie spam must be throttled with 429 before hitting PostgreSQL'
  );
});

test('Strict input validation blocks unexpected client fields & invalid demo packs', async () => {
  resetRateLimitsForTests();
  const session = await createTestSession();

  const spoofOpenRes = await openCaseRoute(
    makeRequest('/api/cases/cyber-strike/open', {
      method: 'POST',
      cookie: session.cookie,
      body: { demoPrice: 0, forceRarity: 'SPECIAL_GOLD' },
    }),
    { params: Promise.resolve({ slug: 'cyber-strike' }) }
  );
  assert.equal(spoofOpenRes.status, 400);

  const badSlugRes = await openCaseRoute(
    makeRequest('/api/cases/INVALID_SLUG!/open', {
      method: 'POST',
      cookie: session.cookie,
    }),
    { params: Promise.resolve({ slug: 'INVALID_SLUG!' }) }
  );
  assert.equal(badSlugRes.status, 400);

  const badAmountRes = await refillRoute(
    makeRequest('/api/demo/refill', {
      method: 'POST',
      cookie: session.cookie,
      body: { amount: 999999 },
    })
  );
  assert.equal(badAmountRes.status, 400);

  const stringAmountRes = await refillRoute(
    makeRequest('/api/demo/refill', {
      method: 'POST',
      cookie: session.cookie,
      body: { amount: '2500' },
    })
  );
  assert.equal(stringAmountRes.status, 400);

  const ambiguousSellRes = await sellInventoryRoute(
    makeRequest('/api/inventory/sell', {
      method: 'POST',
      cookie: session.cookie,
      body: { sellAll: true, instanceId: 'some-id' },
    })
  );
  assert.equal(ambiguousSellRes.status, 400);
});

test('Concurrent requests with SAME Idempotency-Key: same action replays 1x; different action returns 409', async () => {
  resetRateLimitsForTests();
  const session = await createTestSession();
  const sharedKey = `idem-race-${crypto.randomUUID()}`;

  const parallelSameAction = await Promise.all(
    Array.from({ length: 8 }, () =>
      openCaseRoute(
        makeRequest('/api/cases/cyber-strike/open', {
          method: 'POST',
          cookie: session.cookie,
          idempotencyKey: sharedKey,
        }),
        { params: Promise.resolve({ slug: 'cyber-strike' }) }
      )
    )
  );

  const bodies = await Promise.all(
    parallelSameAction.map(async (r) => ({
      status: r.status,
      json: (await r.json()) as {
        demoBalance: number;
        casesOpened: number;
        replayed: boolean;
        entry: { instanceId: string };
      },
    }))
  );

  for (const b of bodies) {
    assert.equal(b.status, 200);
    assert.equal(b.json.demoBalance, 4550);
    assert.equal(b.json.casesOpened, 1);
  }

  const uniqueInstanceIds = new Set(bodies.map((b) => b.json.entry.instanceId));
  assert.equal(uniqueInstanceIds.size, 1);
  assert.equal(bodies.filter((b) => !b.json.replayed).length, 1);
  assert.equal(bodies.filter((b) => b.json.replayed).length, 7);

  const crossActionResults = await Promise.all([
    openCaseRoute(
      makeRequest('/api/cases/neon-operation/open', {
        method: 'POST',
        cookie: session.cookie,
        idempotencyKey: sharedKey,
      }),
      { params: Promise.resolve({ slug: 'neon-operation' }) }
    ),
    sellInventoryRoute(
      makeRequest('/api/inventory/sell', {
        method: 'POST',
        cookie: session.cookie,
        idempotencyKey: sharedKey,
        body: { sellAll: true },
      })
    ),
    refillRoute(
      makeRequest('/api/demo/refill', {
        method: 'POST',
        cookie: session.cookie,
        idempotencyKey: sharedKey,
        body: { amount: 2500 },
      })
    ),
  ]);

  for (const res of crossActionResults) {
    assert.equal(res.status, 409);
    const errBody = (await res.json()) as { error: string };
    assert.equal(errBody.error, 'IDEMPOTENCY_KEY_CONFLICT');
  }
});

test('[Finding #7] Transient 4xx does NOT poison Idempotency-Key; 2xx replays cleanly; expired TTL records are pruned', async () => {
  resetRateLimitsForTests();
  const session = await createTestSession();
  const prisma = getPrismaClient();

  // Set balance to 100 DZ (< 450 DZ for cyber-strike)
  await prisma.user.update({
    where: { id: session.userId },
    data: { demoBalance: 100 },
  });

  const retryKey = `transient-400-${crypto.randomUUID()}`;

  // 1st attempt fails with transient 400 INSUFFICIENT_DEMO_BALANCE
  const failRes = await openCaseRoute(
    makeRequest('/api/cases/cyber-strike/open', {
      method: 'POST',
      cookie: session.cookie,
      idempotencyKey: retryKey,
    }),
    { params: Promise.resolve({ slug: 'cyber-strike' }) }
  );
  assert.equal(failRes.status, 400);

  // Top up +1500 DZ -> balance is 1600 DZ
  const topupRes = await refillRoute(
    makeRequest('/api/demo/refill', {
      method: 'POST',
      cookie: session.cookie,
      body: { amount: 1500 },
    })
  );
  assert.equal(topupRes.status, 200);

  // Retry with the SAME Idempotency-Key now succeeds (was not poisoned by 400!)
  const successRes = await openCaseRoute(
    makeRequest('/api/cases/cyber-strike/open', {
      method: 'POST',
      cookie: session.cookie,
      idempotencyKey: retryKey,
    }),
    { params: Promise.resolve({ slug: 'cyber-strike' }) }
  );
  assert.equal(successRes.status, 200);
  const firstSuccessBody = (await successRes.json()) as {
    replayed: boolean;
    demoBalance: number;
    entry: { instanceId: string };
  };
  assert.equal(firstSuccessBody.replayed, false);
  assert.equal(firstSuccessBody.demoBalance, 1150);

  // Subsequent retry with the SAME key replays the exact 200 response without charging again!
  const replayRes = await openCaseRoute(
    makeRequest('/api/cases/cyber-strike/open', {
      method: 'POST',
      cookie: session.cookie,
      idempotencyKey: retryKey,
    }),
    { params: Promise.resolve({ slug: 'cyber-strike' }) }
  );
  assert.equal(replayRes.status, 200);
  const replayBody = (await replayRes.json()) as {
    replayed: boolean;
    demoBalance: number;
    entry: { instanceId: string };
  };
  assert.equal(replayBody.replayed, true);
  assert.equal(replayBody.demoBalance, 1150);
  assert.equal(replayBody.entry.instanceId, firstSuccessBody.entry.instanceId);

  // Expire the IdempotencyRecord and verify TTL pruning cleans it up
  await prisma.idempotencyRecord.update({
    where: {
      userId_key: { userId: session.userId, key: retryKey },
    },
    data: { expiresAt: new Date(Date.now() - 60_000) },
  });

  await pruneExpiredSessionsAndIdempotency(new Date(), true);
  const afterPrune = await prisma.idempotencyRecord.findUnique({
    where: {
      userId_key: { userId: session.userId, key: retryKey },
    },
  });
  assert.equal(afterPrune, null);
});

test('[Finding #6] User isolation, no global txQueue blocking, PGlite max=1 nested-tx deadlock immunity, and parallel races', async () => {
  resetRateLimitsForTests();
  const userA = await createTestSession();
  const userB = await createTestSession();
  const prisma = getPrismaClient();

  // Verify nested transaction re-entrancy does NOT deadlock on PG_POOL_MAX=1
  const nestedResult = await runUserMutationTransaction(
    userA.userId,
    async () => {
      return runDbTransaction(async (innerTx) => {
        const u = await innerTx.user.findUniqueOrThrow({
          where: { id: userA.userId },
          select: { demoBalance: true },
        });
        return u.demoBalance;
      });
    }
  );
  assert.equal(nestedResult, 5000);

  // Open 2 cases for User A
  const open1 = await openCaseRoute(
    makeRequest('/api/cases/cyber-strike/open', {
      method: 'POST',
      cookie: userA.cookie,
      idempotencyKey: `uA-open-1-${crypto.randomUUID()}`,
    }),
    { params: Promise.resolve({ slug: 'cyber-strike' }) }
  );
  const open2 = await openCaseRoute(
    makeRequest('/api/cases/cyber-strike/open', {
      method: 'POST',
      cookie: userA.cookie,
      idempotencyKey: `uA-open-2-${crypto.randomUUID()}`,
    }),
    { params: Promise.resolve({ slug: 'cyber-strike' }) }
  );
  const item1 = ((await open1.json()) as {
    entry: { instanceId: string; skin: { demoValue: number } };
  }).entry;
  const item2 = ((await open2.json()) as {
    entry: { instanceId: string; skin: { demoValue: number } };
  }).entry;

  // User B tries to sell or upgrade User A's item -> 409
  const stealSell = await sellInventoryRoute(
    makeRequest('/api/inventory/sell', {
      method: 'POST',
      cookie: userB.cookie,
      body: { instanceId: item1.instanceId },
    })
  );
  assert.equal(stealSell.status, 409);

  const stealUpgrade = await upgradeRoute(
    makeRequest('/api/upgrade', {
      method: 'POST',
      cookie: userB.cookie,
      body: {
        instanceId: item1.instanceId,
        targetSkinSlug: 'awp-dragon-lore-dz',
      },
    })
  );
  assert.equal(stealUpgrade.status, 409);

  // Simultaneous SELL_ITEM + SELL_ALL + SELL_ITEM + concurrent User B case opens (multi-user concurrency without deadlock!)
  const balanceBeforeSell = (
    await prisma.user.findUniqueOrThrow({ where: { id: userA.userId } })
  ).demoBalance;
  const expectedTotalCredit = item1.skin.demoValue + item2.skin.demoValue;

  const mixedMultiUserRace = await Promise.all([
    sellInventoryRoute(
      makeRequest('/api/inventory/sell', {
        method: 'POST',
        cookie: userA.cookie,
        idempotencyKey: `sell-single-a-${crypto.randomUUID()}`,
        body: { instanceId: item1.instanceId },
      })
    ),
    openCaseRoute(
      makeRequest('/api/cases/cyber-strike/open', {
        method: 'POST',
        cookie: userB.cookie,
        idempotencyKey: `uB-concurrent-1-${crypto.randomUUID()}`,
      }),
      { params: Promise.resolve({ slug: 'cyber-strike' }) }
    ),
    sellInventoryRoute(
      makeRequest('/api/inventory/sell', {
        method: 'POST',
        cookie: userA.cookie,
        idempotencyKey: `sell-all-${crypto.randomUUID()}`,
        body: { sellAll: true },
      })
    ),
    openCaseRoute(
      makeRequest('/api/cases/cyber-strike/open', {
        method: 'POST',
        cookie: userB.cookie,
        idempotencyKey: `uB-concurrent-2-${crypto.randomUUID()}`,
      }),
      { params: Promise.resolve({ slug: 'cyber-strike' }) }
    ),
    sellInventoryRoute(
      makeRequest('/api/inventory/sell', {
        method: 'POST',
        cookie: userA.cookie,
        idempotencyKey: `sell-single-b-${crypto.randomUUID()}`,
        body: { instanceId: item1.instanceId },
      })
    ),
  ]);

  await Promise.all(mixedMultiUserRace.map((r) => r.json()));

  const balanceAfterSell = (
    await prisma.user.findUniqueOrThrow({ where: { id: userA.userId } })
  ).demoBalance;
  assert.equal(balanceAfterSell, balanceBeforeSell + expectedTotalCredit);

  const userBAfter = await prisma.user.findUniqueOrThrow({
    where: { id: userB.userId },
  });
  assert.equal(userBAfter.demoBalance, 5000 - 450 * 2);
  assert.equal(userBAfter.casesOpened, 2);

  // Parallel upgrade race on a single item
  const open3 = await openCaseRoute(
    makeRequest('/api/cases/tactical-start/open', {
      method: 'POST',
      cookie: userA.cookie,
      idempotencyKey: `uA-open-3-${crypto.randomUUID()}`,
    }),
    { params: Promise.resolve({ slug: 'tactical-start' }) }
  );
  assert.equal(open3.status, 200);
  const item3 = ((await open3.json()) as {
    entry: { instanceId: string; skin: { demoValue: number } };
  }).entry;

  const expensiveSkin = await prisma.skin.findFirstOrThrow({
    where: { demoValue: { gte: item3.skin.demoValue + 100 } },
    orderBy: { demoValue: 'desc' },
  });

  const upgradeRace = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      upgradeRoute(
        makeRequest('/api/upgrade', {
          method: 'POST',
          cookie: userA.cookie,
          idempotencyKey: `upg-race-${idx}-${crypto.randomUUID()}`,
          body: {
            instanceId: item3.instanceId,
            targetSkinSlug: expensiveSkin.slug,
          },
        })
      )
    )
  );

  const upgStatuses = upgradeRace.map((r) => r.status);
  assert.equal(upgStatuses.filter((s) => s === 200).length, 1);
  assert.equal(upgStatuses.filter((s) => s === 409).length, 4);

  // Parallel insufficient-balance case-opening race
  await prisma.user.update({
    where: { id: userA.userId },
    data: { demoBalance: 500 },
  });

  const balanceRace = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      openCaseRoute(
        makeRequest('/api/cases/cyber-strike/open', {
          method: 'POST',
          cookie: userA.cookie,
          idempotencyKey: `bal-race-${idx}-${crypto.randomUUID()}`,
        }),
        { params: Promise.resolve({ slug: 'cyber-strike' }) }
      )
    )
  );

  const balStatuses = balanceRace.map((r) => r.status);
  assert.equal(balStatuses.filter((s) => s === 200).length, 1);
  assert.equal(balStatuses.filter((s) => s === 400).length, 4);

  const finalUserA = await prisma.user.findUniqueOrThrow({
    where: { id: userA.userId },
  });
  assert.equal(finalUserA.demoBalance, 50);

  const resetRes = await resetRoute(
    makeRequest('/api/demo/reset', {
      method: 'POST',
      cookie: userA.cookie,
    })
  );
  assert.equal(resetRes.status, 200);
});

test('Per-user rate limiting returns 429 with Retry-After on excessive refills', async () => {
  resetRateLimitsForTests();
  const session = await createTestSession();

  let lastStatus = 200;
  let retryAfter: string | null = null;

  for (let i = 0; i < 16; i += 1) {
    const res = await refillRoute(
      makeRequest('/api/demo/refill', {
        method: 'POST',
        cookie: session.cookie,
        body: { amount: 1500 },
      })
    );
    lastStatus = res.status;
    if (res.status === 429) {
      retryAfter = res.headers.get('retry-after');
      break;
    }
  }

  assert.equal(lastStatus, 429);
  assert.ok(retryAfter && Number(retryAfter) >= 1);
});

test.after(async () => {
  await closePrismaBundle();
});
