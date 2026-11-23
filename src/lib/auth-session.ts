import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { User } from '@prisma/client';
import { APP_CONFIG } from '@/lib/config';
import { getPrismaClient, runDbTransaction } from '@/lib/prisma';
import {
  enforceRateLimitResponse,
  getClientIp,
  validateSessionSecret,
} from '@/lib/security';

export const DEMO_SESSION_COOKIE = 'dz_demo_session';
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

const HEX_64_RE = /^[0-9a-f]{64}$/;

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

export function isHttpsRequest(req: NextRequest): boolean {
  const forwardedProto = req.headers.get('x-forwarded-proto');
  if (forwardedProto) {
    return forwardedProto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return req.nextUrl.protocol === 'https:';
}

export interface ResolvedDemoAuth {
  user: User;
  cookieToSet: { value: string; isHttps: boolean } | null;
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

  const createdUser = await runDbTransaction(async (tx) => {
    // Opportunistically clean up expired sessions
    await tx.demoSession.deleteMany({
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
        isHttps: isHttpsRequest(req),
      },
    },
  };
}

export type ActiveUserResult =
  | { ok: true; user: User; tokenHash: string }
  | { ok: false; response: NextResponse };

/**
 * Enforces an existing valid, non-expired, non-revoked `HttpOnly` session cookie
 * for all state-mutating endpoints (`POST` / `DELETE`).
 * Never silently creates a fresh 5000 DZ user when a tampered, expired, or revoked cookie is presented.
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
    return { ok: false, response: clearSessionCookie(res, isHttpsRequest(req)) };
  }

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
    return { ok: false, response: clearSessionCookie(res, isHttpsRequest(req)) };
  }

  return {
    ok: true,
    user: existingSession.user,
    tokenHash,
  };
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

  if (cookieToSet.isHttps) {
    res.cookies.set({
      name: DEMO_SESSION_COOKIE,
      value: cookieToSet.value,
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      partitioned: true,
      path: '/',
      maxAge: SESSION_TTL_SECONDS,
    });
  } else {
    res.cookies.set({
      name: DEMO_SESSION_COOKIE,
      value: cookieToSet.value,
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      path: '/',
      maxAge: SESSION_TTL_SECONDS,
    });
  }

  return res;
}

export function clearSessionCookie<T>(
  res: NextResponse<T>,
  isHttps: boolean
): NextResponse<T> {
  if (isHttps) {
    res.cookies.set({
      name: DEMO_SESSION_COOKIE,
      value: '',
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      partitioned: true,
      path: '/',
      maxAge: 0,
    });
  } else {
    res.cookies.set({
      name: DEMO_SESSION_COOKIE,
      value: '',
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      path: '/',
      maxAge: 0,
    });
  }
  return res;
}
