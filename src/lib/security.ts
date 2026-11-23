import { NextRequest, NextResponse } from 'next/server';
import { assertDemoModeActive } from '@/lib/config';

const MIN_SESSION_SECRET_LENGTH = 32;
const MIN_SESSION_SECRET_DISTINCT_CHARS = 10;

const FORBIDDEN_SECRET_PATTERNS = [
  'dropzone-demo',
  'change-in-prod',
  'changeme',
  'change-me',
  'fallback',
  'your-secret',
  'replace-me',
  'replace-with',
  'example-secret',
  'default-secret',
  'password',
  '12345678',
  'secret-key',
];

export class SessionConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionConfigurationError';
  }
}

export function validateSessionSecret(rawSecret: string | undefined): string {
  const secret = rawSecret?.trim() ?? '';

  if (!secret) {
    throw new SessionConfigurationError(
      'SESSION_SECRET is missing. Generate a unique secret (e.g. `openssl rand -hex 32`) and set SESSION_SECRET in your .env file.'
    );
  }

  if (secret.length < MIN_SESSION_SECRET_LENGTH) {
    throw new SessionConfigurationError(
      `SESSION_SECRET is too short (${secret.length} chars; minimum is ${MIN_SESSION_SECRET_LENGTH}). Generate a strong secret via \`openssl rand -hex 32\`.`
    );
  }

  const lower = secret.toLowerCase();
  for (const forbidden of FORBIDDEN_SECRET_PATTERNS) {
    if (lower.includes(forbidden)) {
      throw new SessionConfigurationError(
        `SESSION_SECRET contains forbidden placeholder/default pattern "${forbidden}". Generate a unique secret via \`openssl rand -hex 32\`.`
      );
    }
  }

  const distinctChars = new Set(secret).size;
  if (distinctChars < MIN_SESSION_SECRET_DISTINCT_CHARS) {
    throw new SessionConfigurationError(
      `SESSION_SECRET has insufficient entropy (${distinctChars} distinct characters; minimum is ${MIN_SESSION_SECRET_DISTINCT_CHARS}). Generate a cryptographically random secret via \`openssl rand -hex 32\`.`
    );
  }

  return secret;
}

export function getExpectedHost(req: NextRequest): string {
  const forwardedHost = req.headers
    .get('x-forwarded-host')
    ?.split(',')[0]
    ?.trim()
    .toLowerCase();
  if (forwardedHost) return forwardedHost;

  const hostHeader = req.headers.get('host')?.trim().toLowerCase();
  if (hostHeader) return hostHeader;

  return req.nextUrl.host.toLowerCase();
}

export interface CsrfCheckResult {
  ok: boolean;
  reason?: string;
}

/**
 * Verifies same-origin state-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`).
 * Required especially when cookies use `SameSite=None; Secure; Partitioned` in embedded previews.
 */
export function checkCsrfOrigin(req: NextRequest): CsrfCheckResult {
  const expectedHost = getExpectedHost(req);
  if (!expectedHost) {
    return { ok: false, reason: 'Missing Host header' };
  }

  const originHeader = req.headers.get('origin')?.trim();
  if (originHeader) {
    if (originHeader === 'null') {
      return { ok: false, reason: 'Opaque null Origin is not allowed' };
    }
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(originHeader);
    } catch {
      return { ok: false, reason: 'Malformed Origin header' };
    }

    if (parsedOrigin.host.toLowerCase() !== expectedHost) {
      return {
        ok: false,
        reason: `Origin host "${parsedOrigin.host}" does not match expected host "${expectedHost}"`,
      };
    }

    return { ok: true };
  }

  const secFetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return {
      ok: false,
      reason: 'Cross-site request without matching Origin blocked',
    };
  }

  const refererHeader = req.headers.get('referer')?.trim();
  if (refererHeader) {
    try {
      const parsedReferer = new URL(refererHeader);
      if (parsedReferer.host.toLowerCase() === expectedHost) {
        return { ok: true };
      }
      return {
        ok: false,
        reason: `Referer host "${parsedReferer.host}" does not match expected host "${expectedHost}"`,
      };
    } catch {
      return { ok: false, reason: 'Malformed Referer header' };
    }
  }

  return {
    ok: false,
    reason: 'Missing Origin or Referer header on state-changing request',
  };
}

export function getClientIp(req: NextRequest): string {
  const xff = req.headers.get('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  const realIp = req.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp.slice(0, 64);
  return '127.0.0.1';
}

interface RateBucket {
  timestamps: number[];
}

const globalRateStore = globalThis as unknown as {
  dzRateLimitBuckets?: Map<string, RateBucket>;
  dzRateLimitLastSweep?: number;
};

function getBuckets(): Map<string, RateBucket> {
  if (!globalRateStore.dzRateLimitBuckets) {
    globalRateStore.dzRateLimitBuckets = new Map();
  }
  return globalRateStore.dzRateLimitBuckets;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export function checkRateLimit(params: {
  key: string;
  limit: number;
  windowMs: number;
  now?: number;
}): RateLimitResult {
  const { key, limit, windowMs, now = Date.now() } = params;
  const buckets = getBuckets();

  // Periodic cleanup to bound memory
  const lastSweep = globalRateStore.dzRateLimitLastSweep ?? 0;
  if (now - lastSweep > 60_000 || buckets.size > 5_000) {
    globalRateStore.dzRateLimitLastSweep = now;
    for (const [k, b] of buckets.entries()) {
      const filtered = b.timestamps.filter((t) => now - t < 120_000);
      if (filtered.length === 0) {
        buckets.delete(k);
      } else {
        b.timestamps = filtered;
      }
    }
  }

  const cutoff = now - windowMs;
  const existing = buckets.get(key);
  const recent = existing
    ? existing.timestamps.filter((t) => t > cutoff)
    : [];

  if (recent.length >= limit) {
    const oldest = recent[0] ?? now;
    const retryAfterSec = Math.max(
      1,
      Math.ceil((oldest + windowMs - now) / 1000)
    );
    buckets.set(key, { timestamps: recent });
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec,
    };
  }

  recent.push(now);
  buckets.set(key, { timestamps: recent });

  return {
    allowed: true,
    remaining: Math.max(0, limit - recent.length),
    retryAfterSec: 0,
  };
}

export function resetRateLimitsForTests(): void {
  getBuckets().clear();
}

export function guardStateMutatingRequest(
  req: NextRequest
): NextResponse | null {
  try {
    assertDemoModeActive();
  } catch (err) {
    return NextResponse.json(
      {
        error: 'DEMO_MODE_REQUIRED',
        message:
          err instanceof Error
            ? err.message
            : 'Платформа работает только в DEMO_MODE=true',
      },
      { status: 403 }
    );
  }

  const csrf = checkCsrfOrigin(req);
  if (!csrf.ok) {
    return NextResponse.json(
      {
        error: 'CSRF_FORBIDDEN',
        message: 'Запрос отклонён защитой CSRF (недопустимый Origin)',
      },
      { status: 403 }
    );
  }

  return null;
}

export function enforceRateLimitResponse(params: {
  scope: string;
  subject: string;
  limit: number;
  windowMs: number;
}): NextResponse | null {
  const rl = checkRateLimit({
    key: `${params.scope}:${params.subject}`,
    limit: params.limit,
    windowMs: params.windowMs,
  });

  if (!rl.allowed) {
    return NextResponse.json(
      {
        error: 'RATE_LIMIT_EXCEEDED',
        message: 'Слишком много запросов. Пожалуйста, подождите немного.',
        retryAfterSec: rl.retryAfterSec,
      },
      {
        status: 429,
        headers: {
          'Retry-After': String(rl.retryAfterSec),
        },
      }
    );
  }

  return null;
}
