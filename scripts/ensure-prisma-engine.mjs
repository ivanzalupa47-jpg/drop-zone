import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

async function main() {
  const enginesDir = path.join(
    projectRoot,
    'node_modules',
    '@prisma',
    'engines'
  );
  if (!fs.existsSync(enginesDir)) {
    return;
  }

  const { getBinaryTargetForCurrentPlatform } = require('@prisma/get-platform');
  const { enginesVersion } = require('@prisma/engines-version');

  const binaryTarget = await getBinaryTargetForCurrentPlatform();
  const ext = binaryTarget === 'windows' ? '.exe' : '';
  const targetPath = path.join(
    enginesDir,
    `schema-engine-${binaryTarget}${ext}`
  );
  const wasmRunnerPath = path.join(__dirname, 'prisma-wasm-engine.mjs');

  if (fs.existsSync(targetPath)) {
    try {
      const out = execFileSync(targetPath, ['--version'], {
        encoding: 'utf8',
        timeout: 5000,
      });
      if (out.includes(enginesVersion)) {
        return;
      }
    } catch {
      // Fall through to install real WASM SchemaEngine runner
    }
  }

  if (binaryTarget === 'windows') {
    return;
  }

  const launcherScript = `#!/usr/bin/env node
import(${JSON.stringify(wasmRunnerPath)});
`;

  fs.writeFileSync(targetPath, launcherScript, { mode: 0o755 });
  fs.chmodSync(targetPath, 0o755);
}

main().catch((err) => {
  console.warn('[ensure-prisma-engine] Warning:', err?.message ?? err);
});
