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
import { DEMO_SESSION_COOKIE, verifySignedCookieValue } from '../src/lib/auth-session';
import { closePrismaBundle, getPrismaClient } from '../src/lib/prisma';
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

test('Strict input validation blocks unexpected client fields & invalid demo packs', async () => {
  resetRateLimitsForTests();
  const session = await createTestSession('10.0.2.1');

  // Client attempting to manipulate case price or drop in POST body -> 400
  const spoofOpenRes = await openCaseRoute(
    makeRequest('/api/cases/cyber-strike/open', {
      method: 'POST',
      cookie: session.cookie,
      body: { demoPrice: 0, forceRarity: 'SPECIAL_GOLD' },
    }),
    { params: { slug: 'cyber-strike' } }
  );
  assert.equal(spoofOpenRes.status, 400);

  // Invalid slug characters -> 400
  const badSlugRes = await openCaseRoute(
    makeRequest('/api/cases/INVALID_SLUG!/open', {
      method: 'POST',
      cookie: session.cookie,
    }),
    { params: { slug: 'INVALID_SLUG!' } }
  );
  assert.equal(badSlugRes.status, 400);

  // Arbitrary refill amount or wrong type -> 400 (must NOT fall back to 2500!)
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

  // Ambiguous sell payload with both sellAll: true and instanceId -> 400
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
  const session = await createTestSession('10.0.3.1');
  const sharedKey = `idem-race-${crypto.randomUUID()}`;

  // Fire 8 parallel case-open requests with the EXACT SAME Idempotency-Key
  const parallelSameAction = await Promise.all(
    Array.from({ length: 8 }, () =>
      openCaseRoute(
        makeRequest('/api/cases/cyber-strike/open', {
          method: 'POST',
          cookie: session.cookie,
          idempotencyKey: sharedKey,
        }),
        { params: { slug: 'cyber-strike' } }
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
    // Cyber Strike costs 450 DZ -> 5000 - 450 = 4550 DZ
    assert.equal(b.json.demoBalance, 4550);
    assert.equal(b.json.casesOpened, 1);
  }

  const uniqueInstanceIds = new Set(bodies.map((b) => b.json.entry.instanceId));
  assert.equal(
    uniqueInstanceIds.size,
    1,
    'All 8 parallel duplicate requests must return the exact same single InventoryItem'
  );
  assert.equal(bodies.filter((b) => !b.json.replayed).length, 1);
  assert.equal(bodies.filter((b) => b.json.replayed).length, 7);

  // Now reuse the SAME Idempotency-Key across DIFFERENT actions/endpoints in parallel -> MUST return 409!
  const crossActionResults = await Promise.all([
    openCaseRoute(
      makeRequest('/api/cases/neon-operation/open', {
        method: 'POST',
        cookie: session.cookie,
        idempotencyKey: sharedKey,
      }),
      { params: { slug: 'neon-operation' } }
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

test('User isolation, parallel insufficient-balance race, parallel sell+sellAll race, and parallel upgrade race', async () => {
  resetRateLimitsForTests();
  const userA = await createTestSession('10.0.4.1');
  const userB = await createTestSession('10.0.4.2');
  const prisma = getPrismaClient();

  // Open 2 cases for User A
  const open1 = await openCaseRoute(
    makeRequest('/api/cases/cyber-strike/open', {
      method: 'POST',
      cookie: userA.cookie,
      idempotencyKey: `uA-open-1-${crypto.randomUUID()}`,
    }),
    { params: { slug: 'cyber-strike' } }
  );
  const open2 = await openCaseRoute(
    makeRequest('/api/cases/cyber-strike/open', {
      method: 'POST',
      cookie: userA.cookie,
      idempotencyKey: `uA-open-2-${crypto.randomUUID()}`,
    }),
    { params: { slug: 'cyber-strike' } }
  );
  const item1 = ((await open1.json()) as {
    entry: { instanceId: string; skin: { demoValue: number } };
  }).entry;
  const item2 = ((await open2.json()) as {
    entry: { instanceId: string; skin: { demoValue: number } };
  }).entry;

  // 1. User B tries to sell or upgrade User A's item -> 409, User A's item untouched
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
      body: { instanceId: item1.instanceId, targetSkinSlug: 'awp-dragon-lore-dz' },
    })
  );
  assert.equal(stealUpgrade.status, 409);

  // 2. Simultaneous SELL_ITEM(item1) + SELL_ALL + duplicate SELL_ITEM(item1) with distinct Idempotency-Keys!
  // Total value in User A's inventory right now is item1.demoValue + item2.demoValue.
  const balanceBeforeSell = (
    await prisma.user.findUniqueOrThrow({ where: { id: userA.userId } })
  ).demoBalance;
  const expectedTotalCredit = item1.skin.demoValue + item2.skin.demoValue;

  const sellRaceResponses = await Promise.all([
    sellInventoryRoute(
      makeRequest('/api/inventory/sell', {
        method: 'POST',
        cookie: userA.cookie,
        idempotencyKey: `sell-single-a-${crypto.randomUUID()}`,
        body: { instanceId: item1.instanceId },
      })
    ),
    sellInventoryRoute(
      makeRequest('/api/inventory/sell', {
        method: 'POST',
        cookie: userA.cookie,
        idempotencyKey: `sell-all-${crypto.randomUUID()}`,
        body: { sellAll: true },
      })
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

  // Drain response bodies
  await Promise.all(sellRaceResponses.map((r) => r.json()));

  const balanceAfterSell = (
    await prisma.user.findUniqueOrThrow({ where: { id: userA.userId } })
  ).demoBalance;
  assert.equal(
    balanceAfterSell,
    balanceBeforeSell + expectedTotalCredit,
    'Concurrent SELL_ITEM + SELL_ALL must credit exact item sum 1x with zero double-credit'
  );

  // 3. Parallel upgrade race on a single item (5 simultaneous requests, distinct keys)
  const open3 = await openCaseRoute(
    makeRequest('/api/cases/tactical-start/open', {
      method: 'POST',
      cookie: userA.cookie,
      idempotencyKey: `uA-open-3-${crypto.randomUUID()}`,
    }),
    { params: { slug: 'tactical-start' } }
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
  assert.equal(
    upgStatuses.filter((s) => s === 200).length,
    1,
    'Exactly 1 upgrade request may consume the source item'
  );
  assert.equal(upgStatuses.filter((s) => s === 409).length, 4);

  // 4. Parallel insufficient-balance case-opening race: set balance to 500 DZ, open 5 Cyber Strike (450 DZ each)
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
        { params: { slug: 'cyber-strike' } }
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

  // Reset User A progress and verify clean demo reset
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
  const session = await createTestSession('10.0.5.1');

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
