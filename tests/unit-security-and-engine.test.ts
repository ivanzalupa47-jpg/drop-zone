import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NextRequest } from 'next/server';
import type { Skin } from '@prisma/client';
import { assertDemoModeActive } from '../src/lib/config';
import {
  createSignedCookieValue,
  resolveCookieSecurity,
  verifySignedCookieValue,
} from '../src/lib/auth-session';
import {
  OriginConfigurationError,
  SessionConfigurationError,
  checkCsrfOrigin,
  checkRateLimit,
  getClientIp,
  getRateLimiterBucketCountForTests,
  parseConfiguredOrigins,
  readBoundedBodyText,
  resetRateLimitsForTests,
  validateSessionSecret,
} from '../src/lib/security';
import {
  cryptoRandomUnit,
  parseIdempotencyKey,
  pickWeightedDbSkin,
} from '../src/lib/server-game-engine';

test('SESSION_SECRET validation rejects missing, short, weak, and default secrets', () => {
  assert.throws(
    () => validateSessionSecret(undefined),
    SessionConfigurationError
  );
  assert.throws(() => validateSessionSecret(''), SessionConfigurationError);
  assert.throws(
    () => validateSessionSecret('too-short-secret-12345'),
    SessionConfigurationError
  );
  assert.throws(
    () =>
      validateSessionSecret('dropzone-demo-only-hmac-secret-change-in-prod'),
    SessionConfigurationError
  );
  assert.throws(
    () =>
      validateSessionSecret(
        'dropzone-demo-fallback-hmac-secret-do-not-use-real-money'
      ),
    SessionConfigurationError
  );
  assert.throws(
    () => validateSessionSecret('a'.repeat(64)),
    SessionConfigurationError
  );

  const strongSecret = crypto.randomBytes(32).toString('hex');
  assert.equal(validateSessionSecret(strongSecret), strongSecret);
});

test('DEMO_MODE=true guard blocks any attempt to disable demo mode', () => {
  assert.equal(assertDemoModeActive({ DEMO_MODE: 'true' }), true);
  assert.equal(
    assertDemoModeActive({
      DEMO_MODE: 'true',
      NEXT_PUBLIC_DEMO_MODE: 'true',
    }),
    true
  );

  assert.throws(
    () => assertDemoModeActive({ DEMO_MODE: 'false' }),
    /DEMO_MODE_BYPASS_BLOCKED/
  );
  assert.throws(
    () => assertDemoModeActive({ DEMO_MODE: '0' }),
    /DEMO_MODE_BYPASS_BLOCKED/
  );
  assert.throws(
    () =>
      assertDemoModeActive({
        DEMO_MODE: 'true',
        NEXT_PUBLIC_DEMO_MODE: 'false',
      }),
    /DEMO_MODE_BYPASS_BLOCKED/
  );
});

test('HMAC session cookie signing & constant-time verification', () => {
  const secretA = crypto.randomBytes(32).toString('hex');
  const secretB = crypto.randomBytes(32).toString('hex');

  const { cookieValue, tokenHash } = createSignedCookieValue(secretA);
  assert.equal(verifySignedCookieValue(cookieValue, secretA), tokenHash);
  assert.equal(verifySignedCookieValue(cookieValue, secretB), null);

  const [rawToken, sig] = cookieValue.split('.');
  const flippedSig = (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1);
  assert.equal(
    verifySignedCookieValue(`${rawToken}.${flippedSig}`, secretA),
    null
  );

  assert.equal(verifySignedCookieValue('not-a-valid-cookie', secretA), null);
  assert.equal(verifySignedCookieValue('abc.def.ghi', secretA), null);
});

test('[Finding #1] getClientIp ignores spoofed X-Forwarded-For/X-Real-IP unless TRUST_PROXY=true and walks right-to-left hops', () => {
  const spoofedReq = new NextRequest('http://localhost:3000/api/session', {
    headers: {
      'x-forwarded-for': '203.0.113.42, 198.51.100.7',
      'x-real-ip': '203.0.113.99',
    },
  });

  // Default TRUST_PROXY=false: spoofed headers must be completely ignored
  assert.equal(getClientIp(spoofedReq, {}), '127.0.0.1');
  assert.equal(getClientIp(spoofedReq, { TRUST_PROXY: 'false' }), '127.0.0.1');

  // TRUST_PROXY=true, 1 trusted hop: takes rightmost valid IP (ignores leftmost spoofed IP)
  assert.equal(
    getClientIp(spoofedReq, { TRUST_PROXY: 'true', TRUSTED_PROXY_HOPS: '1' }),
    '198.51.100.7'
  );

  // TRUST_PROXY=true, 2 trusted hops (e.g. CDN + ALB):
  const twoHopReq = new NextRequest('http://localhost:3000/api/session', {
    headers: {
      'x-forwarded-for': '203.0.113.199, 198.51.100.7, 10.0.0.12',
    },
  });
  assert.equal(
    getClientIp(twoHopReq, { TRUST_PROXY: 'true', TRUSTED_PROXY_HOPS: '2' }),
    '198.51.100.7'
  );

  // Garbage injected on left of X-Forwarded-For does not break valid trailing proxy IP
  const garbageLeftReq = new NextRequest('http://localhost:3000/api/session', {
    headers: {
      'x-forwarded-for': 'spoofed-garbage-token, ::ffff:198.51.100.7',
    },
  });
  assert.equal(
    getClientIp(garbageLeftReq, {
      TRUST_PROXY: 'true',
      TRUSTED_PROXY_HOPS: '1',
    }),
    '198.51.100.7'
  );

  // Invalid TRUSTED_PROXY_HOPS rejected
  assert.throws(
    () =>
      getClientIp(spoofedReq, {
        TRUST_PROXY: 'true',
        TRUSTED_PROXY_HOPS: '0',
      }),
    OriginConfigurationError
  );
  assert.throws(
    () =>
      getClientIp(spoofedReq, {
        TRUST_PROXY: 'true',
        TRUSTED_PROXY_HOPS: 'invalid',
      }),
    OriginConfigurationError
  );
});

test('[Finding #5] CSRF Origin, untrusted X-Forwarded-Host/Proto, production Secure cookies, and APP_ORIGIN/ALLOWED_ORIGINS', () => {
  const sameOriginReq = new NextRequest('http://localhost:3000/api/upgrade', {
    method: 'POST',
    headers: {
      host: 'localhost:3000',
      origin: 'http://localhost:3000',
    },
  });
  assert.equal(checkCsrfOrigin(sameOriginReq, {}).ok, true);

  // Forged X-Forwarded-Host MUST be ignored when TRUST_PROXY is false
  const untrustedProxyReq = new NextRequest(
    'http://127.0.0.1:3000/api/cases/cyber-strike/open',
    {
      method: 'POST',
      headers: {
        host: '127.0.0.1:3000',
        'x-forwarded-host': '3000-sandbox123.e2b.app',
        'x-forwarded-proto': 'https',
        origin: 'https://3000-sandbox123.e2b.app',
      },
    }
  );
  assert.equal(checkCsrfOrigin(untrustedProxyReq, {}).ok, false);

  // With TRUST_PROXY=true, trusted reverse proxy headers match properly
  assert.equal(
    checkCsrfOrigin(untrustedProxyReq, {
      TRUST_PROXY: 'true',
      ALLOWED_ORIGINS: 'https://*.e2b.app',
    }).ok,
    true
  );

  // APP_ORIGIN / ALLOWED_ORIGINS blocks origins not on the allowlist even if Host header matches
  assert.equal(
    checkCsrfOrigin(sameOriginReq, {
      APP_ORIGIN: 'https://dropzone.example.com',
    }).ok,
    false
  );

  assert.throws(
    () => parseConfiguredOrigins({ APP_ORIGIN: 'ftp://bad.example.com' }),
    OriginConfigurationError
  );
  assert.throws(
    () => parseConfiguredOrigins({ APP_ORIGIN: 'https://*.wildcard.invalid' }),
    OriginConfigurationError
  );

  // Cookie security: forged X-Forwarded-Proto: http in production MUST NOT strip Secure attribute
  const prodForgedHttpReq = new NextRequest(
    'http://dropzone.example.com/api/session',
    {
      headers: {
        host: 'dropzone.example.com',
        'x-forwarded-proto': 'http',
      },
    }
  );
  const prodCookieSec = resolveCookieSecurity(prodForgedHttpReq, {
    NODE_ENV: 'production',
    TRUST_PROXY: 'true',
  });
  assert.equal(prodCookieSec.secure, true);
  assert.equal(prodCookieSec.sameSite, 'lax');

  // Forged X-Forwarded-Proto: https on local HTTP dev without TRUST_PROXY MUST NOT force Secure cookie
  const devForgedHttpsReq = new NextRequest(
    'http://localhost:3000/api/session',
    {
      headers: {
        host: 'localhost:3000',
        'x-forwarded-proto': 'https',
      },
    }
  );
  assert.equal(
    resolveCookieSecurity(devForgedHttpsReq, { NODE_ENV: 'development' })
      .secure,
    false
  );

  // Arena preview host (*.e2b.app) gets Secure + SameSite=None + Partitioned
  const previewReq = new NextRequest(
    'http://3000-sandbox.e2b.app/api/session',
    {
      headers: { host: '3000-sandbox.e2b.app' },
    }
  );
  const previewSec = resolveCookieSecurity(previewReq, {
    NODE_ENV: 'development',
  });
  assert.equal(previewSec.secure, true);
  assert.equal(previewSec.sameSite, 'none');
  assert.equal(previewSec.partitioned, true);
});

test('[Finding #4 & #7] Bounded body reader (413) & bounded rate-limiter memory (LRU cap)', async () => {
  resetRateLimitsForTests();
  const baseTime = 1_700_000_000_000;

  for (let i = 0; i < 3; i += 1) {
    const res = checkRateLimit({
      key: 'unit:test-ip',
      limit: 3,
      windowMs: 10_000,
      now: baseTime + i * 100,
    });
    assert.equal(res.allowed, true);
  }
  assert.equal(
    checkRateLimit({
      key: 'unit:test-ip',
      limit: 3,
      windowMs: 10_000,
      now: baseTime + 500,
    }).allowed,
    false
  );
  assert.equal(
    checkRateLimit({
      key: 'unit:test-ip',
      limit: 3,
      windowMs: 10_000,
      now: baseTime + 11_000,
    }).allowed,
    true
  );

  // Hard memory cap enforcement under high-cardinality burst
  resetRateLimitsForTests();
  for (let i = 0; i < 200; i += 1) {
    checkRateLimit({
      key: `flood:${i}`,
      limit: 5,
      windowMs: 60_000,
      now: baseTime,
      maxBuckets: 50,
    });
  }
  assert.ok(
    getRateLimiterBucketCountForTests() <= 50,
    `Expected bucket count <= 50, got ${getRateLimiterBucketCountForTests()}`
  );

  // Streaming chunked body without Content-Length exceeding 4096 bytes -> 413
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('{"a":"'));
      controller.enqueue(encoder.encode('x'.repeat(4200)));
      controller.enqueue(encoder.encode('"}'));
      controller.close();
    },
  });
  const rawStreamReq = new Request('http://localhost:3000/api/upgrade', {
    method: 'POST',
    body: stream,
    duplex: 'half',
  } as globalThis.RequestInit & { duplex: 'half' });
  const chunkedOversizedReq = new NextRequest(rawStreamReq);
  const boundedRes = await readBoundedBodyText(chunkedOversizedReq, 4096);
  assert.equal(boundedRes.ok, false);
  if (!boundedRes.ok) {
    assert.equal(boundedRes.response.status, 413);
  }
});

test('Idempotency-Key parser rejects oversized (>128) or malformed keys instead of truncating', () => {
  const validReq = new NextRequest('http://localhost:3000/api/upgrade', {
    method: 'POST',
    headers: { 'idempotency-key': 'open-cyber-strike-12345' },
  });
  const parsedValid = parseIdempotencyKey(validReq);
  assert.equal(parsedValid.ok, true);
  if (parsedValid.ok) {
    assert.equal(parsedValid.key, 'open-cyber-strike-12345');
  }

  const oversizedReq = new NextRequest('http://localhost:3000/api/upgrade', {
    method: 'POST',
    headers: { 'idempotency-key': 'k'.repeat(129) },
  });
  const parsedOversized = parseIdempotencyKey(oversizedReq);
  assert.equal(parsedOversized.ok, false);
  if (!parsedOversized.ok) {
    assert.equal(parsedOversized.response.status, 400);
  }

  const spaceReq = new NextRequest('http://localhost:3000/api/upgrade', {
    method: 'POST',
    headers: { 'idempotency-key': 'bad key with spaces' },
  });
  assert.equal(parseIdempotencyKey(spaceReq).ok, false);
});

test('Weighted CSPRNG respects configured case probabilities', () => {
  const makeSkin = (slug: string): Skin => ({
    id: slug,
    slug,
    weapon: 'AK-47',
    skinName: slug,
    kind: 'RIFLE',
    rarity: 'MIL_SPEC',
    demoValue: 100,
    wearLabel: 'Factory New',
    accentHex: '#4B69FF',
    createdAt: new Date(),
  });

  const entries = [
    { dropChance: 80, skin: makeSkin('common-skin') },
    { dropChance: 19, skin: makeSkin('rare-skin') },
    { dropChance: 1, skin: makeSkin('gold-skin') },
  ];

  const counts: Record<string, number> = {
    'common-skin': 0,
    'rare-skin': 0,
    'gold-skin': 0,
  };

  for (let i = 0; i < 10_000; i += 1) {
    const unit = cryptoRandomUnit();
    assert.ok(unit >= 0 && unit < 1);
    const picked = pickWeightedDbSkin(entries);
    counts[picked.slug] += 1;
  }

  assert.ok(counts['common-skin'] > 7600 && counts['common-skin'] < 8400);
  assert.ok(counts['rare-skin'] > 1600 && counts['rare-skin'] < 2200);
  assert.ok(counts['gold-skin'] > 40 && counts['gold-skin'] < 200);
});

test('[Finding #2, #3, #8] Prisma WASM shadow diff/char introspection, exact versions, pathToFileURL, Next CSP/images config, and .gitignore .env.*', async () => {
  // 1. Negative prisma validate test (proves real WASM SchemaEngine, not /bin/true)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dz-prisma-validate-'));
  const badSchemaPath = path.join(tmpDir, 'bad.prisma');
  fs.writeFileSync(
    badSchemaPath,
    `
datasource db {
  provider = "postgresql"
}
model BrokenModel {
  id NonExistentScalarType @id
}
`,
    'utf8'
  );

  try {
    let failedAsExpected = false;
    try {
      execFileSync('npx', ['prisma', 'validate', '--schema', badSchemaPath], {
        cwd: process.cwd(),
        stdio: 'pipe',
      });
    } catch {
      failedAsExpected = true;
    }
    assert.equal(failedAsExpected, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. Real isolated shadow DB diff (--from-migrations -> --to-schema) & PostgreSQL char introspection (--from-config-datasource -> --to-schema)
  execFileSync(
    'npx',
    [
      'prisma',
      'migrate',
      'diff',
      '--from-migrations',
      'prisma/migrations',
      '--to-schema',
      'prisma/schema.prisma',
      '--exit-code',
    ],
    { cwd: process.cwd(), stdio: 'pipe' }
  );
  execFileSync(
    'npx',
    [
      'prisma',
      'migrate',
      'diff',
      '--from-config-datasource',
      '--to-schema',
      'prisma/schema.prisma',
      '--exit-code',
    ],
    { cwd: process.cwd(), stdio: 'pipe' }
  );

  // 3. Exact pinned Prisma & WASM versions + pathToFileURL usage
  const pkgJson = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')
  ) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  for (const [dep, ver] of [
    ['@prisma/client', pkgJson.dependencies['@prisma/client']],
    ['@prisma/adapter-pg', pkgJson.dependencies['@prisma/adapter-pg']],
    ['prisma', pkgJson.devDependencies.prisma],
    [
      '@prisma/schema-engine-wasm',
      pkgJson.devDependencies['@prisma/schema-engine-wasm'],
    ],
    ['@electric-sql/pglite', pkgJson.devDependencies['@electric-sql/pglite']],
    [
      '@electric-sql/pglite-socket',
      pkgJson.devDependencies['@electric-sql/pglite-socket'],
    ],
  ]) {
    assert.ok(ver && !ver.startsWith('^') && !ver.startsWith('~'), `${dep} must be pinned exactly, got ${ver}`);
  }

  const ensureSrc = fs.readFileSync(
    path.join(process.cwd(), 'scripts/ensure-prisma-engine.mjs'),
    'utf8'
  );
  const wasmBridgeSrc = fs.readFileSync(
    path.join(process.cwd(), 'scripts/prisma-wasm-engine.mjs'),
    'utf8'
  );
  assert.ok(ensureSrc.includes('pathToFileURL'));
  assert.ok(wasmBridgeSrc.includes('pathToFileURL'));

  // 4. Next.js security config: images.unoptimized, CSP frame-ancestors compatible with preview, no serverActions
  const nextConfigMod = (await import('../next.config.mjs')) as {
    default: {
      images?: { unoptimized?: boolean };
      experimental?: { serverActions?: unknown };
      headers?: () => Promise<
        Array<{ source: string; headers: Array<{ key: string; value: string }> }>
      >;
    };
  };
  const nextCfg = nextConfigMod.default;
  assert.equal(nextCfg.images?.unoptimized, true);
  assert.equal(nextCfg.experimental?.serverActions, undefined);
  assert.ok(nextCfg.headers);
  const headerRules = await nextCfg.headers();
  const rootHeaders = new Map(
    headerRules[0].headers.map((h) => [h.key.toLowerCase(), h.value])
  );
  const csp = rootHeaders.get('content-security-policy') ?? '';
  assert.ok(csp.includes("frame-ancestors 'self'"));
  assert.ok(csp.includes('https://*.e2b.app'));
  assert.ok(csp.includes('https://*.arena.ai'));
  assert.ok(!csp.includes('frame-ancestors *'));
  assert.equal(rootHeaders.get('x-content-type-options'), 'nosniff');
  assert.equal(
    rootHeaders.get('referrer-policy'),
    'strict-origin-when-cross-origin'
  );
  assert.ok((rootHeaders.get('permissions-policy') ?? '').includes('payment=()'));

  // 5. .gitignore ignores all .env.* variants while keeping .env.example unignored
  for (const ignoredEnv of [
    '.env',
    '.env.local',
    '.env.production',
    '.env.staging',
    '.env.development',
  ]) {
    const out = execFileSync('git', ['check-ignore', ignoredEnv], {
      cwd: process.cwd(),
      encoding: 'utf8',
    }).trim();
    assert.equal(out, ignoredEnv);
  }

  let exampleIgnored = true;
  try {
    execFileSync('git', ['check-ignore', '.env.example'], {
      cwd: process.cwd(),
      stdio: 'pipe',
    });
  } catch {
    exampleIgnored = false;
  }
  assert.equal(exampleIgnored, false, '.env.example must NOT be gitignored');
});
