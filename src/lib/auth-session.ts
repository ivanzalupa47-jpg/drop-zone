import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { User } from '@prisma/client';
import { APP_CONFIG } from '@/lib/config';
import { getPrismaClient, runDbTransaction } from '@/lib/prisma';
import {
  EnvLike,
  checkContentLengthHeader,
  enforceRateLimitResponse,
  getClientIp,
  getExpectedHost,
  getExpectedProtocol,
  MAX_JSON_BODY_BYTES,
  validateSessionSecret,
} from '@/lib/security';

export const DEMO_SESSION_COOKIE = 'dz_demo_session';
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
export const REVOKED_SESSION_RETENTION_MS = 24 * 60 * 60 * 1000; // 24 hours

const HEX_64_RE = /^[0-9a-f]{64}$/;
const SESSION_CLEANUP_INTERVAL_MS = 60_000;

const globalSessionCleanup = globalThis as unknown as {
  dzLastSessionCleanupAt?: number;
};

export function getSessionSecret(): string {
  return validateSessionSecret(process.env.SESSION_SECRET);
}

function signRawTokenBytes(rawToken: string, secret: string): Buffer {
  return crypto.createHmac('sha256', secret).update(rawToken).digest();
}

export function hashRawToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function createSignedCookieValue(
  secret: string = getSessionSecret()
): {
  cookieValue: string;
  tokenHash: string;
} {
  const validatedSecret = validateSessionSecret(secret);
  const rawToken = crypto.randomBytes(32).toString('hex');
  const sig = signRawTokenBytes(rawToken, validatedSecret).toString('hex');
  return {
    cookieValue: `${rawToken}.${sig}`,
    tokenHash: hashRawToken(rawToken),
  };
}

export function verifySignedCookieValue(
  cookieValue: string,
  secret: string = getSessionSecret()
): string | null {
  const validatedSecret = validateSessionSecret(secret);
  const parts = cookieValue.split('.');
  if (parts.length !== 2) return null;
  const [rawToken, providedSig] = parts;
  if (!HEX_64_RE.test(rawToken) || !HEX_64_RE.test(providedSig)) return null;

  const providedBytes = Buffer.from(providedSig, 'hex');
  const expectedBytes = signRawTokenBytes(rawToken, validatedSecret);
  if (providedBytes.length !== expectedBytes.length) return null;
  if (!crypto.timingSafeEqual(providedBytes, expectedBytes)) return null;

  return hashRawToken(rawToken);
}

export interface CookieSecurityAttributes {
  secure: boolean;
  sameSite: 'lax' | 'none';
  partitioned: boolean;
}

function isLoopbackHostname(hostWithOptionalPort: string): boolean {
  const lower = hostWithOptionalPort.toLowerCase();
  if (lower.startsWith('[::1]')) return true;
  const hostOnly = lower.split(':')[0];
  return hostOnly === 'localhost' || hostOnly === '127.0.0.1';
}

function isEmbeddedPreviewHost(hostWithOptionalPort: string): boolean {
  const hostOnly = hostWithOptionalPort.toLowerCase().split(':')[0];
  return hostOnly.endsWith('.e2b.app') || hostOnly.endsWith('.e2b.dev');
}

/**
 * Determines secure cookie attributes without trusting unauthenticated `X-Forwarded-Proto`:
 * - `X-Forwarded-Proto` / `X-Forwarded-Host` are consulted ONLY when `TRUST_PROXY=true`.
 * - In `NODE_ENV=production`, `secure: true` is enforced unconditionally unless explicitly
 *   running on loopback with `ALLOW_INSECURE_LOOPBACK_COOKIE=true`.
 * - Embedded cross-site preview hosts (`*.e2b.app`) receive `Secure; SameSite=None; Partitioned`.
 */
export function resolveCookieSecurity(
  req: NextRequest,
  env: EnvLike = process.env
): CookieSecurityAttributes {
  const expectedHost = getExpectedHost(req, env);
  const embeddedPreview =
    isEmbeddedPreviewHost(expectedHost) ||
    env.ALLOW_EMBEDDED_COOKIES?.trim().toLowerCase() === 'true';

  if (embeddedPreview) {
    return {
      secure: true,
      sameSite: 'none',
      partitioned: true,
    };
  }

  const isProd = env.NODE_ENV === 'production';
  const allowInsecureLoopback =
    env.ALLOW_INSECURE_LOOPBACK_COOKIE?.trim().toLowerCase() === 'true' &&
    isLoopbackHostname(expectedHost);

  const isHttps =
    (isProd && !allowInsecureLoopback) ||
    getExpectedProtocol(req, env) === 'https:';

  return {
    secure: isHttps,
    sameSite: 'lax',
    partitioned: false,
  };
}

export function isHttpsRequest(
  req: NextRequest,
  env: EnvLike = process.env
): boolean {
  return resolveCookieSecurity(req, env).secure;
}

export async function pruneExpiredSessionsAndIdempotency(
  now: Date = new Date(),
  force: boolean = false
): Promise<void> {
  const lastRun = globalSessionCleanup.dzLastSessionCleanupAt ?? 0;
  if (!force && now.getTime() - lastRun < SESSION_CLEANUP_INTERVAL_MS) {
    return;
  }
  globalSessionCleanup.dzLastSessionCleanupAt = now.getTime();

  const prisma = getPrismaClient();
  const revokedCutoff = new Date(
    now.getTime() - REVOKED_SESSION_RETENTION_MS
  );

  await prisma.demoSession.deleteMany({
    where: {
      OR: [
        { expiresAt: { lte: now } },
        { revokedAt: { lte: revokedCutoff } },
      ],
    },
  });

  await prisma.idempotencyRecord.deleteMany({
    where: {
      expiresAt: { lte: now },
    },
  });
}

export interface ResolvedDemoAuth {
  user: User;
  cookieToSet: {
    value: string;
    security: CookieSecurityAttributes;
  } | null;
}

export type SessionResolutionResult =
  | { ok: true; auth: ResolvedDemoAuth }
  | { ok: false; response: NextResponse };

export async function getOrCreateDemoUser(
  req: NextRequest
): Promise<SessionResolutionResult> {
  // Fail fast if SESSION_SECRET is missing or weak
  getSessionSecret();

  const prisma = getPrismaClient();
  const now = new Date();
  const rawCookie = req.cookies.get(DEMO_SESSION_COOKIE)?.value;

  if (rawCookie) {
    const tokenHash = verifySignedCookieValue(rawCookie);
    if (tokenHash) {
      const existingSession = await prisma.demoSession.findUnique({
        where: { tokenHash },
        include: { user: true },
      });

      if (
        existingSession &&
        existingSession.revokedAt === null &&
        existingSession.expiresAt > now
      ) {
        await pruneExpiredSessionsAndIdempotency(now).catch(() => {});
        return {
          ok: true,
          auth: {
            user: existingSession.user,
            cookieToSet: null,
          },
        };
      }
    }
  }

  const clientIp = getClientIp(req);
  const rateBlocked = enforceRateLimitResponse({
    scope: 'session-init',
    subject: clientIp,
    limit: 25,
    windowMs: 60_000,
  });
  if (rateBlocked) {
    return { ok: false, response: rateBlocked };
  }

  const { cookieValue, tokenHash } = createSignedCookieValue();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000);
  const revokedCutoff = new Date(
    now.getTime() - REVOKED_SESSION_RETENTION_MS
  );

  const createdUser = await runDbTransaction(async (tx) => {
    await tx.demoSession.deleteMany({
      where: {
        OR: [
          { expiresAt: { lte: now } },
          { revokedAt: { lte: revokedCutoff } },
        ],
      },
    });
    await tx.idempotencyRecord.deleteMany({
      where: {
        expiresAt: { lte: now },
      },
    });

    let username = `Operator_${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const conflict = await tx.user.findUnique({ where: { username } });
    if (conflict) {
      username = `Operator_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    }

    const user = await tx.user.create({
      data: {
        username,
        demoBalance: APP_CONFIG.initialDemoBalance, // strictly 5000 DZ on server
        casesOpened: 0,
        upgradesTried: 0,
      },
    });

    await tx.demoSession.create({
      data: {
        tokenHash,
        userId: user.id,
        expiresAt,
      },
    });

    return user;
  });

  return {
    ok: true,
    auth: {
      user: createdUser,
      cookieToSet: {
        value: cookieValue,
        security: resolveCookieSecurity(req),
      },
    },
  };
}

export type PrecheckMutatingAuthResult =
  | { ok: true; tokenHash: string }
  | { ok: false; response: NextResponse };

/**
 * Performs zero-DB, zero-body-stream pre-authentication and rate limiting on POST endpoints:
 * 1. Rejects oversized `Content-Length` (> 4096 bytes) with `413` before reading body or hitting DB.
 * 2. Verifies HMAC cookie signature in memory (rate-limiting missing/invalid cookie attempts by IP).
 * 3. Enforces route rate limit keyed by verified `tokenHash` BEFORE reading body or querying PostgreSQL,
 *    preventing DB floods from revoked/expired cookies.
 */
export function precheckMutatingSessionAndRateLimit(
  req: NextRequest,
  rateConfig: {
    scope: string;
    limit: number;
    windowMs: number;
    maxBodyBytes?: number;
  }
): PrecheckMutatingAuthResult {
  getSessionSecret();

  const contentLengthErr = checkContentLengthHeader(
    req,
    rateConfig.maxBodyBytes ?? MAX_JSON_BODY_BYTES
  );
  if (contentLengthErr) {
    return { ok: false, response: contentLengthErr };
  }

  const rawCookie = req.cookies.get(DEMO_SESSION_COOKIE)?.value;
  if (!rawCookie) {
    const ipRl = enforceRateLimitResponse({
      scope: `${rateConfig.scope}:unauth`,
      subject: getClientIp(req),
      limit: 60,
      windowMs: 60_000,
    });
    if (ipRl) return { ok: false, response: ipRl };

    return {
      ok: false,
      response: NextResponse.json(
        {
          error: 'SESSION_REQUIRED',
          message: 'Активная демо-сессия отсутствует. Обновите страницу.',
        },
        { status: 401 }
      ),
    };
  }

  const tokenHash = verifySignedCookieValue(rawCookie);
  if (!tokenHash) {
    const ipRl = enforceRateLimitResponse({
      scope: `${rateConfig.scope}:badsig`,
      subject: getClientIp(req),
      limit: 60,
      windowMs: 60_000,
    });
    if (ipRl) return { ok: false, response: ipRl };

    const res = NextResponse.json(
      {
        error: 'INVALID_SESSION_SIGNATURE',
        message: 'Недействительная подпись сессии. Выполните повторный вход.',
      },
      { status: 401 }
    );
    return {
      ok: false,
      response: clearSessionCookie(res, resolveCookieSecurity(req)),
    };
  }

  const tokenRl = enforceRateLimitResponse({
    scope: `${rateConfig.scope}:token`,
    subject: tokenHash,
    limit: rateConfig.limit,
    windowMs: rateConfig.windowMs,
  });
  if (tokenRl) {
    return { ok: false, response: tokenRl };
  }

  return { ok: true, tokenHash };
}

export type ActiveUserResult =
  | { ok: true; user: User; tokenHash: string }
  | { ok: false; response: NextResponse };

export async function loadVerifiedDemoSessionUser(
  req: NextRequest,
  tokenHash: string,
  rateConfig?: {
    scope: string;
    limit: number;
    windowMs: number;
  }
): Promise<ActiveUserResult> {
  const prisma = getPrismaClient();
  const now = new Date();
  const existingSession = await prisma.demoSession.findUnique({
    where: { tokenHash },
    include: { user: true },
  });

  if (
    !existingSession ||
    existingSession.revokedAt !== null ||
    existingSession.expiresAt <= now
  ) {
    const res = NextResponse.json(
      {
        error: 'SESSION_EXPIRED_OR_REVOKED',
        message: 'Сессия истекла или была отозвана. Обновите страницу.',
      },
      { status: 401 }
    );
    return {
      ok: false,
      response: clearSessionCookie(res, resolveCookieSecurity(req)),
    };
  }

  if (rateConfig) {
    const userRl = enforceRateLimitResponse({
      scope: `${rateConfig.scope}:user`,
      subject: existingSession.user.id,
      limit: rateConfig.limit,
      windowMs: rateConfig.windowMs,
    });
    if (userRl) {
      return { ok: false, response: userRl };
    }
  }

  await pruneExpiredSessionsAndIdempotency(now).catch(() => {});

  return {
    ok: true,
    user: existingSession.user,
    tokenHash,
  };
}

/**
 * Enforces an existing valid, non-expired, non-revoked `HttpOnly` session cookie
 * for state-mutating endpoints.
 */
export async function requireActiveDemoUser(
  req: NextRequest
): Promise<ActiveUserResult> {
  getSessionSecret();

  const rawCookie = req.cookies.get(DEMO_SESSION_COOKIE)?.value;
  if (!rawCookie) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: 'SESSION_REQUIRED',
          message: 'Активная демо-сессия отсутствует. Обновите страницу.',
        },
        { status: 401 }
      ),
    };
  }

  const tokenHash = verifySignedCookieValue(rawCookie);
  if (!tokenHash) {
    const res = NextResponse.json(
      {
        error: 'INVALID_SESSION_SIGNATURE',
        message: 'Недействительная подпись сессии. Выполните повторный вход.',
      },
      { status: 401 }
    );
    return {
      ok: false,
      response: clearSessionCookie(res, resolveCookieSecurity(req)),
    };
  }

  return loadVerifiedDemoSessionUser(req, tokenHash);
}

export async function revokeDemoSession(req: NextRequest): Promise<boolean> {
  getSessionSecret();
  const rawCookie = req.cookies.get(DEMO_SESSION_COOKIE)?.value;
  if (!rawCookie) return false;

  const tokenHash = verifySignedCookieValue(rawCookie);
  if (!tokenHash) return false;

  const updated = await runDbTransaction((tx) =>
    tx.demoSession.updateMany({
      where: {
        tokenHash,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
      },
    })
  );

  return updated.count > 0;
}

export function attachSessionCookie<T>(
  res: NextResponse<T>,
  cookieToSet: ResolvedDemoAuth['cookieToSet']
): NextResponse<T> {
  if (!cookieToSet) return res;

  const { security } = cookieToSet;
  res.cookies.set({
    name: DEMO_SESSION_COOKIE,
    value: cookieToSet.value,
    httpOnly: true,
    secure: security.secure,
    sameSite: security.sameSite,
    ...(security.partitioned ? { partitioned: true } : {}),
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });

  return res;
}

export function clearSessionCookie<T>(
  res: NextResponse<T>,
  securityOrIsHttps: CookieSecurityAttributes | boolean
): NextResponse<T> {
  const security: CookieSecurityAttributes =
    typeof securityOrIsHttps === 'boolean'
      ? {
          secure: securityOrIsHttps,
          sameSite: securityOrIsHttps ? 'none' : 'lax',
          partitioned: securityOrIsHttps,
        }
      : securityOrIsHttps;

  res.cookies.set({
    name: DEMO_SESSION_COOKIE,
    value: '',
    httpOnly: true,
    secure: security.secure,
    sameSite: security.sameSite,
    ...(security.partitioned ? { partitioned: true } : {}),
    path: '/',
    maxAge: 0,
  });

  return res;
}
