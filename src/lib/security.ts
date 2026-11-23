import { NextRequest, NextResponse } from 'next/server';
import { assertDemoModeActive } from '@/lib/config';

const MIN_SESSION_SECRET_LENGTH = 32;
const MIN_SESSION_SECRET_DISTINCT_CHARS = 10;
export const MAX_JSON_BODY_BYTES = 4096;
export const MAX_RATE_LIMIT_BUCKETS = 10_000;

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

const HOST_HEADER_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])(?::\d{1,5})?$/i;

export class SessionConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionConfigurationError';
  }
}

export class OriginConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OriginConfigurationError';
  }
}

export type EnvLike = Record<string, string | undefined>;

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

export function isTrustProxyEnabled(env: EnvLike = process.env): boolean {
  const raw = env.TRUST_PROXY?.trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

export function getTrustedProxyHops(env: EnvLike = process.env): number {
  const raw = env.TRUSTED_PROXY_HOPS?.trim();
  if (!raw) return 1;
  if (!/^\d+$/.test(raw)) {
    throw new OriginConfigurationError(
      `Invalid TRUSTED_PROXY_HOPS="${raw}": expected an integer between 1 and 16.`
    );
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 16) {
    throw new OriginConfigurationError(
      `Invalid TRUSTED_PROXY_HOPS="${raw}": expected an integer between 1 and 16.`
    );
  }
  return parsed;
}

export interface OriginRule {
  protocol: 'http:' | 'https:';
  wildcardSubdomain: boolean;
  hostSuffix: string; // e.g. '.e2b.app' when wildcard, or exact 'example.com:3000'
}

function parseSingleOriginPattern(rawPattern: string, sourceName: string): OriginRule {
  const trimmed = rawPattern.trim();
  const wildcardMatch = trimmed.match(/^(https?):\/\/\*\.([a-z0-9.-]+(?::\d{1,5})?)$/i);
  if (wildcardMatch) {
    const protocol = `${wildcardMatch[1].toLowerCase()}:` as 'http:' | 'https:';
    const baseHost = wildcardMatch[2].toLowerCase();
    if (!HOST_HEADER_RE.test(baseHost) || baseHost.startsWith('.')) {
      throw new OriginConfigurationError(
        `Invalid wildcard origin "${trimmed}" in ${sourceName}.`
      );
    }
    return {
      protocol,
      wildcardSubdomain: true,
      hostSuffix: `.${baseHost}`,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new OriginConfigurationError(
      `Invalid origin URL "${trimmed}" in ${sourceName}. Expected format like "https://example.com".`
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OriginConfigurationError(
      `Unsupported protocol "${parsed.protocol}" in ${sourceName}; only http:// and https:// are allowed.`
    );
  }

  if (
    parsed.username ||
    parsed.password ||
    (parsed.pathname && parsed.pathname !== '/') ||
    parsed.search ||
    parsed.hash
  ) {
    throw new OriginConfigurationError(
      `Origin "${trimmed}" in ${sourceName} must not contain path, query, fragment, or credentials.`
    );
  }

  return {
    protocol: parsed.protocol,
    wildcardSubdomain: false,
    hostSuffix: parsed.host.toLowerCase(),
  };
}

export function parseConfiguredOrigins(env: EnvLike = process.env): OriginRule[] {
  const rules: OriginRule[] = [];
  const appOrigin = env.APP_ORIGIN?.trim();
  if (appOrigin) {
    if (appOrigin.includes('*')) {
      throw new OriginConfigurationError(
        `APP_ORIGIN ("${appOrigin}") must be a single canonical origin without wildcards.`
      );
    }
    rules.push(parseSingleOriginPattern(appOrigin, 'APP_ORIGIN'));
  }

  const allowedRaw = env.ALLOWED_ORIGINS?.trim();
  if (allowedRaw) {
    for (const part of allowedRaw.split(',')) {
      const item = part.trim();
      if (!item) continue;
      rules.push(parseSingleOriginPattern(item, 'ALLOWED_ORIGINS'));
    }
  }

  return rules;
}

export function matchesOriginRule(candidate: URL, rule: OriginRule): boolean {
  if (candidate.protocol.toLowerCase() !== rule.protocol) {
    return false;
  }
  const host = candidate.host.toLowerCase();
  if (!rule.wildcardSubdomain) {
    return host === rule.hostSuffix;
  }
  return (
    host.endsWith(rule.hostSuffix) && host.length > rule.hostSuffix.length
  );
}

function isValidIpv4(candidate: string): boolean {
  const parts = candidate.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

function isValidIpv6(candidate: string): boolean {
  if (candidate.includes(':::')) return false;
  const doubleColonParts = candidate.split('::');
  if (doubleColonParts.length > 2) return false;

  const hasCompression = doubleColonParts.length === 2;
  const leftRaw = doubleColonParts[0];
  const rightRaw = hasCompression ? doubleColonParts[1] : '';

  const leftGroups = leftRaw ? leftRaw.split(':') : [];
  const rightGroups = rightRaw ? rightRaw.split(':') : [];

  // Optional embedded IPv4 tail (e.g. ::ffff:198.51.100.7)
  let embeddedIpv4Groups = 0;
  const tailTarget = rightGroups.length > 0 ? rightGroups : leftGroups;
  if (
    tailTarget.length > 0 &&
    tailTarget[tailTarget.length - 1].includes('.')
  ) {
    const ipv4Tail = tailTarget.pop()!;
    if (!isValidIpv4(ipv4Tail)) return false;
    embeddedIpv4Groups = 2;
  }

  const hexGroupRe = /^[0-9a-f]{1,4}$/i;
  for (const g of [...leftGroups, ...rightGroups]) {
    if (!hexGroupRe.test(g)) return false;
  }

  const totalGroups =
    leftGroups.length + rightGroups.length + embeddedIpv4Groups;
  if (hasCompression) {
    return totalGroups < 8;
  }
  return totalGroups === 8;
}

function detectIpVersion(candidate: string): 0 | 4 | 6 {
  if (isValidIpv4(candidate)) return 4;
  if (isValidIpv6(candidate)) return 6;
  return 0;
}

export function normalizeValidIp(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let candidate = raw.trim();
  if (!candidate || candidate.length > 64) return null;

  // Handle bracketed IPv6 with optional port: [2001:db8::1]:443
  if (candidate.startsWith('[')) {
    const closeIdx = candidate.indexOf(']');
    if (closeIdx <= 1) return null;
    const afterBracket = candidate.slice(closeIdx + 1);
    if (afterBracket && !/^:\d{1,5}$/.test(afterBracket)) return null;
    candidate = candidate.slice(1, closeIdx);
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(candidate)) {
    // IPv4 with port: 198.51.100.7:54321
    candidate = candidate.slice(0, candidate.lastIndexOf(':'));
  }

  // Strip optional IPv6 zone identifier (%eth0)
  const zoneIdx = candidate.indexOf('%');
  if (zoneIdx > 0) {
    candidate = candidate.slice(0, zoneIdx);
  }

  const version = detectIpVersion(candidate);
  if (version === 0) return null;

  const lower = candidate.toLowerCase();
  if (version === 6 && lower.startsWith('::ffff:')) {
    const mappedV4 = lower.slice('::ffff:'.length);
    if (isValidIpv4(mappedV4)) {
      return mappedV4;
    }
  }

  return lower;
}

export function getClientIp(
  req: NextRequest,
  env: EnvLike = process.env
): string {
  const directIp = normalizeValidIp(
    (req as NextRequest & { ip?: string }).ip ?? null
  );

  if (!isTrustProxyEnabled(env)) {
    return directIp ?? '127.0.0.1';
  }

  const hops = getTrustedProxyHops(env);
  const xff = req.headers.get('x-forwarded-for');
  if (xff) {
    const rawParts = xff.split(',');
    const validTrailingChain: string[] = [];

    // Walk right-to-left: trusted proxies append observed client IPs to the right of X-Forwarded-For.
    // Stop immediately if a non-IP/spoofed token is encountered further left.
    for (let i = rawParts.length - 1; i >= 0; i -= 1) {
      const ip = normalizeValidIp(rawParts[i]);
      if (!ip) break;
      validTrailingChain.unshift(ip);
    }

    if (validTrailingChain.length > 0) {
      const targetIndex = Math.max(0, validTrailingChain.length - hops);
      return validTrailingChain[targetIndex];
    }
  }

  if (hops === 1) {
    const realIp = normalizeValidIp(req.headers.get('x-real-ip'));
    if (realIp) return realIp;
  }

  return directIp ?? '127.0.0.1';
}

function sanitizeHostHeader(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 255) return null;
  if (!HOST_HEADER_RE.test(trimmed)) return null;
  return trimmed;
}

export function getExpectedHost(
  req: NextRequest,
  env: EnvLike = process.env
): string {
  if (isTrustProxyEnabled(env)) {
    const forwardedHost = sanitizeHostHeader(
      req.headers.get('x-forwarded-host')?.split(',')[0]
    );
    if (forwardedHost) return forwardedHost;
  }

  const hostHeader = sanitizeHostHeader(req.headers.get('host'));
  if (hostHeader) return hostHeader;

  return sanitizeHostHeader(req.nextUrl.host) ?? '';
}

export function getExpectedProtocol(
  req: NextRequest,
  env: EnvLike = process.env
): 'http:' | 'https:' {
  const appOrigin = env.APP_ORIGIN?.trim();
  if (appOrigin) {
    const [rule] = parseConfiguredOrigins({ APP_ORIGIN: appOrigin });
    if (rule) return rule.protocol;
  }

  if (isTrustProxyEnabled(env)) {
    const forwardedProto = req.headers
      .get('x-forwarded-proto')
      ?.split(',')[0]
      ?.trim()
      .toLowerCase();
    if (forwardedProto === 'https') return 'https:';
    if (forwardedProto === 'http') return 'http:';
  }

  return req.nextUrl.protocol === 'https:' ? 'https:' : 'http:';
}

export interface CsrfCheckResult {
  ok: boolean;
  reason?: string;
}

/**
 * Verifies same-origin state-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`).
 * Never trusts `X-Forwarded-Host` or `X-Forwarded-Proto` unless `TRUST_PROXY=true`,
 * and enforces `APP_ORIGIN` / `ALLOWED_ORIGINS` when configured.
 */
export function checkCsrfOrigin(
  req: NextRequest,
  env: EnvLike = process.env
): CsrfCheckResult {
  let configuredRules: OriginRule[];
  try {
    configuredRules = parseConfiguredOrigins(env);
  } catch (err) {
    return {
      ok: false,
      reason:
        err instanceof Error ? err.message : 'Invalid origin configuration',
    };
  }

  const expectedHost = getExpectedHost(req, env);
  if (!expectedHost) {
    return { ok: false, reason: 'Missing or invalid Host header' };
  }

  const expectedProtocol = getExpectedProtocol(req, env);

  const validateCandidateUrl = (
    candidate: URL,
    label: 'Origin' | 'Referer'
  ): CsrfCheckResult => {
    if (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') {
      return { ok: false, reason: `Unsupported ${label} protocol` };
    }

    if (expectedProtocol === 'https:' && candidate.protocol !== 'https:') {
      return {
        ok: false,
        reason: `${label} protocol "${candidate.protocol}" cannot downgrade HTTPS target`,
      };
    }

    if (candidate.host.toLowerCase() !== expectedHost) {
      return {
        ok: false,
        reason: `${label} host "${candidate.host}" does not match expected host "${expectedHost}"`,
      };
    }

    if (
      configuredRules.length > 0 &&
      !configuredRules.some((rule) => matchesOriginRule(candidate, rule))
    ) {
      return {
        ok: false,
        reason: `${label} "${candidate.origin}" is not permitted by APP_ORIGIN / ALLOWED_ORIGINS`,
      };
    }

    return { ok: true };
  };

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

    return validateCandidateUrl(parsedOrigin, 'Origin');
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
    let parsedReferer: URL;
    try {
      parsedReferer = new URL(refererHeader);
    } catch {
      return { ok: false, reason: 'Malformed Referer header' };
    }
    return validateCandidateUrl(parsedReferer, 'Referer');
  }

  return {
    ok: false,
    reason: 'Missing Origin or Referer header on state-changing request',
  };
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

export function getRateLimiterBucketCountForTests(): number {
  return getBuckets().size;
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
  maxBuckets?: number;
}): RateLimitResult {
  const {
    key,
    limit,
    windowMs,
    now = Date.now(),
    maxBuckets = MAX_RATE_LIMIT_BUCKETS,
  } = params;
  const buckets = getBuckets();

  // Periodic expired-entry sweep
  const lastSweep = globalRateStore.dzRateLimitLastSweep ?? 0;
  if (now - lastSweep > 30_000 || buckets.size >= maxBuckets) {
    globalRateStore.dzRateLimitLastSweep = now;
    const sweepHorizon = Math.max(windowMs, 120_000);
    for (const [k, b] of buckets.entries()) {
      const filtered = b.timestamps.filter((t) => now - t < sweepHorizon);
      if (filtered.length === 0) {
        buckets.delete(k);
      } else {
        b.timestamps = filtered;
      }
    }
  }

  const cutoff = now - windowMs;
  const existing = buckets.get(key);
  const recent = existing ? existing.timestamps.filter((t) => t > cutoff) : [];

  if (recent.length >= limit) {
    const oldest = recent[0] ?? now;
    const retryAfterSec = Math.max(
      1,
      Math.ceil((oldest + windowMs - now) / 1000)
    );
    // Refresh LRU order
    buckets.delete(key);
    buckets.set(key, { timestamps: recent });
    while (buckets.size > maxBuckets) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec,
    };
  }

  recent.push(now);
  buckets.delete(key);
  buckets.set(key, { timestamps: recent });

  // Strict hard memory bound via LRU eviction
  while (buckets.size > maxBuckets) {
    const oldestKey = buckets.keys().next().value;
    if (oldestKey === undefined) break;
    buckets.delete(oldestKey);
  }

  return {
    allowed: true,
    remaining: Math.max(0, limit - recent.length),
    retryAfterSec: 0,
  };
}

export function resetRateLimitsForTests(): void {
  getBuckets().clear();
  globalRateStore.dzRateLimitLastSweep = 0;
}

export function guardStateMutatingRequest(
  req: NextRequest,
  env: EnvLike = process.env
): NextResponse | null {
  try {
    assertDemoModeActive(env);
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

  const csrf = checkCsrfOrigin(req, env);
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

function payloadTooLargeResponse(maxBytes: number): NextResponse {
  return NextResponse.json(
    {
      error: 'PAYLOAD_TOO_LARGE',
      message: `Превышен допустимый размер тела запроса (максимум ${maxBytes} байт)`,
    },
    { status: 413 }
  );
}

export function checkContentLengthHeader(
  req: NextRequest,
  maxBytes: number = MAX_JSON_BODY_BYTES
): NextResponse | null {
  const rawLen = req.headers.get('content-length')?.trim();
  if (!rawLen) return null;
  if (!/^\d+$/.test(rawLen)) {
    return NextResponse.json(
      {
        error: 'INVALID_CONTENT_LENGTH',
        message: 'Некорректный заголовок Content-Length',
      },
      { status: 400 }
    );
  }
  const len = Number(rawLen);
  if (!Number.isSafeInteger(len) || len > maxBytes) {
    return payloadTooLargeResponse(maxBytes);
  }
  return null;
}

export type BoundedBodyTextResult =
  | { ok: true; text: string }
  | { ok: false; response: NextResponse };

/**
 * Streams request body up to `maxBytes` bytes (default 4096).
 * Aborts immediately with `413 PAYLOAD_TOO_LARGE` without buffering oversized streams.
 */
export async function readBoundedBodyText(
  req: NextRequest,
  maxBytes: number = MAX_JSON_BODY_BYTES
): Promise<BoundedBodyTextResult> {
  const headerErr = checkContentLengthHeader(req, maxBytes);
  if (headerErr) {
    return { ok: false, response: headerErr };
  }

  if (!req.body) {
    return { ok: true, text: '' };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, response: payloadTooLargeResponse(maxBytes) };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0) {
    return { ok: true, text: '' };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder('utf-8', { fatal: false }).decode(merged);
  return { ok: true, text };
}
