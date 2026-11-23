import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { assertDemoModeActive } from '../src/lib/config';
import {
  createSignedCookieValue,
  verifySignedCookieValue,
} from '../src/lib/auth-session';
import {
  SessionConfigurationError,
  checkCsrfOrigin,
  checkRateLimit,
  resetRateLimitsForTests,
  validateSessionSecret,
} from '../src/lib/security';
import {
  cryptoRandomUnit,
  parseIdempotencyKey,
  pickWeightedDbSkin,
} from '../src/lib/server-game-engine';
import type { Skin } from '@prisma/client';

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

  // Wrong secret rejected
  assert.equal(verifySignedCookieValue(cookieValue, secretB), null);

  // Tampered signature rejected
  const [rawToken, sig] = cookieValue.split('.');
  const flippedSig =
    (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1);
  assert.equal(
    verifySignedCookieValue(`${rawToken}.${flippedSig}`, secretA),
    null
  );

  // Malformed cookies rejected
  assert.equal(verifySignedCookieValue('not-a-valid-cookie', secretA), null);
  assert.equal(verifySignedCookieValue('abc.def.ghi', secretA), null);
});

test('CSRF Origin & Referer validation enforces strict same-host matching', () => {
  const sameOriginReq = new NextRequest('http://localhost:3000/api/upgrade', {
    method: 'POST',
    headers: {
      host: 'localhost:3000',
      origin: 'http://localhost:3000',
    },
  });
  assert.equal(checkCsrfOrigin(sameOriginReq).ok, true);

  const previewProxyReq = new NextRequest(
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
  assert.equal(checkCsrfOrigin(previewProxyReq).ok, true);

  const evilOriginReq = new NextRequest('http://localhost:3000/api/upgrade', {
    method: 'POST',
    headers: {
      host: 'localhost:3000',
      origin: 'https://evil-attacker.example',
    },
  });
  assert.equal(checkCsrfOrigin(evilOriginReq).ok, false);

  const nullOriginReq = new NextRequest('http://localhost:3000/api/upgrade', {
    method: 'POST',
    headers: {
      host: 'localhost:3000',
      origin: 'null',
    },
  });
  assert.equal(checkCsrfOrigin(nullOriginReq).ok, false);

  const missingHeadersReq = new NextRequest(
    'http://localhost:3000/api/upgrade',
    {
      method: 'POST',
      headers: {
        host: 'localhost:3000',
      },
    }
  );
  assert.equal(checkCsrfOrigin(missingHeadersReq).ok, false);
});

test('Rate limiter blocks burst above limit and resets after window', () => {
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

  const blocked = checkRateLimit({
    key: 'unit:test-ip',
    limit: 3,
    windowMs: 10_000,
    now: baseTime + 500,
  });
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1);

  const afterWindow = checkRateLimit({
    key: 'unit:test-ip',
    limit: 3,
    windowMs: 10_000,
    now: baseTime + 11_000,
  });
  assert.equal(afterWindow.allowed, true);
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

  const iterations = 10_000;
  for (let i = 0; i < iterations; i += 1) {
    const unit = cryptoRandomUnit();
    assert.ok(unit >= 0 && unit < 1);
    const picked = pickWeightedDbSkin(entries);
    counts[picked.slug] += 1;
  }

  assert.ok(
    counts['common-skin'] > 7600 && counts['common-skin'] < 8400,
    `Expected ~8000 common drops, got ${counts['common-skin']}`
  );
  assert.ok(
    counts['rare-skin'] > 1600 && counts['rare-skin'] < 2200,
    `Expected ~1900 rare drops, got ${counts['rare-skin']}`
  );
  assert.ok(
    counts['gold-skin'] > 40 && counts['gold-skin'] < 200,
    `Expected ~100 gold drops, got ${counts['gold-skin']}`
  );
});

test('Real Prisma CLI schema validation rejects invalid schema (not mocked with /bin/true)', () => {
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
    assert.equal(
      failedAsExpected,
      true,
      'prisma validate must fail on an invalid Prisma schema'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
