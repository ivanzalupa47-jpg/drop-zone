import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
  const sewPkgPath = path.join(
    projectRoot,
    'node_modules',
    '@prisma',
    'schema-engine-wasm',
    'package.json'
  );

  if (fs.existsSync(sewPkgPath)) {
    const sewPkg = JSON.parse(fs.readFileSync(sewPkgPath, 'utf8'));
    if (!String(sewPkg.version || '').includes(enginesVersion)) {
      throw new Error(
        `[ensure-prisma-engine] Engine commit mismatch: @prisma/engines-version expects "${enginesVersion}", ` +
          `but @prisma/schema-engine-wasm is "${sewPkg.version}". Pin matching exact versions in package.json.`
      );
    }
  }

  const binaryTarget = await getBinaryTargetForCurrentPlatform();
  const ext = binaryTarget === 'windows' ? '.exe' : '';
  const targetPath = path.join(
    enginesDir,
    `schema-engine-${binaryTarget}${ext}`
  );
  const wasmRunnerPath = path.join(__dirname, 'prisma-wasm-engine.mjs');
  const wasmRunnerUrl = pathToFileURL(wasmRunnerPath).href;

  if (binaryTarget === 'windows') {
    return;
  }

  const launcherScript = `#!/usr/bin/env node
import(${JSON.stringify(wasmRunnerUrl)});
`;

  if (fs.existsSync(targetPath)) {
    try {
      const stat = fs.statSync(targetPath);
      if (stat.size > 1024) {
        // Real native schema-engine binary (>1 KB); verify it runs and matches enginesVersion
        const out = execFileSync(targetPath, ['--version'], {
          encoding: 'utf8',
          timeout: 5000,
        });
        if (out.includes(enginesVersion)) {
          return;
        }
      } else {
        const existingContent = fs.readFileSync(targetPath, 'utf8');
        if (existingContent === launcherScript) {
          const out = execFileSync(targetPath, ['--version'], {
            encoding: 'utf8',
            timeout: 5000,
          });
          if (out.includes(enginesVersion)) {
            return;
          }
        }
      }
    } catch {
      // Fall through to install updated WASM SchemaEngine launcher
    }
  }

  fs.writeFileSync(targetPath, launcherScript, { mode: 0o755 });
  fs.chmodSync(targetPath, 0o755);
}

main().catch((err) => {
  console.error('[ensure-prisma-engine] Error:', err?.message ?? err);
  process.exit(1);
});
