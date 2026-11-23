export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { assertDemoModeActive } = await import('@/lib/config');
    const { validateSessionSecret } = await import('@/lib/security');

    try {
      assertDemoModeActive();
      validateSessionSecret(process.env.SESSION_SECRET);
    } catch (err) {
      console.error(
        '\n[DROP ZONE FATAL CONFIG ERROR]',
        err instanceof Error ? err.message : err
      );
      process.exit(1);
    }
  }
}
