import { build as esbuild } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as viteBuild } from 'vite';

const require = createRequire(import.meta.url);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tscJs = require.resolve('typescript/bin/tsc');

// 1. Emit declaration files for main, preload, utility
execFileSync(process.execPath, [tscJs, '-p', 'tsconfig.main.json'], {
  cwd: rootDir,
  stdio: 'inherit',
});

// 2. Bundle preload as single standalone CJS script for sandbox: true compatibility
await esbuild({
  entryPoints: [path.join(rootDir, 'preload/src/index.ts')],
  outfile: path.join(rootDir, 'dist/preload/index.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  sourcemap: true,
});

// 3. Bundle main process modules and utility worker scripts (keeping electron & node:sqlite external)
const mainEntries = [
  { in: 'main/index.ts', out: 'dist/main/index.cjs' },
  { in: 'main/local-data/index.ts', out: 'dist/main/local-data/index.cjs' },
  { in: 'main/auth/index.ts', out: 'dist/main/auth/index.cjs' },
  { in: 'main/ipc/ipc-broker.ts', out: 'dist/main/ipc/ipc-broker.cjs' },
  { in: 'main/lifecycle/window-security.ts', out: 'dist/main/lifecycle/window-security.cjs' },
  { in: 'utility/index.ts', out: 'dist/utility/index.cjs' },
  { in: 'utility/scanning/scanner-worker.ts', out: 'dist/utility/scanning/scanner-worker.cjs' },
];

for (const entry of mainEntries) {
  await esbuild({
    entryPoints: [path.join(rootDir, entry.in)],
    outfile: path.join(rootDir, entry.out),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron', 'libsql'],
    sourcemap: true,
  });
}

// 4. Build sandboxed React renderer via Vite programmatic API
await viteBuild({
  configFile: path.join(rootDir, 'vite.config.ts'),
});
