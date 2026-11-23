import { assertDemoModeActive } from '@/lib/config';
import {
  getTrustedProxyHops,
  isTrustProxyEnabled,
  parseConfiguredOrigins,
  validateSessionSecret,
} from '@/lib/security';

export async function register(): Promise<void> {
  assertDemoModeActive();
  validateSessionSecret(process.env.SESSION_SECRET);
  parseConfiguredOrigins(process.env);
  if (isTrustProxyEnabled(process.env)) {
    getTrustedProxyHops(process.env);
  }
}
