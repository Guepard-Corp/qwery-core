#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const platformPackage = `@qwery/cli-${process.platform}-${process.arch}`;

function resolveLibDir() {
  try {
    const require = createRequire(import.meta.url);
    return join(dirname(require.resolve(`${platformPackage}/package.json`)), 'lib');
  } catch {
    return undefined;
  }
}

function installSource() {
  const launcher = realpathSync(fileURLToPath(import.meta.url));
  return launcher.includes(`${sep}.bun${sep}`) ? 'bun' : 'npm';
}

function prependPath(dir, current) {
  return current ? `${dir}${delimiter}${current}` : dir;
}

const libDir = resolveLibDir();
if (libDir === undefined) {
  console.error(
    `qwery: no prebuilt binary for ${process.platform}-${process.arch} (${platformPackage} is not installed).\n` +
      'Supported: darwin-arm64, darwin-x64, linux-x64, linux-arm64. ' +
      'Reinstall without --omit=optional, or use https://github.com/Guepard-Corp/qwery-core#install.',
  );
  process.exit(1);
}

const result = spawnSync(join(libDir, 'qwery-bin'), process.argv.slice(2), {
  stdio: 'inherit',
  env: {
    ...process.env,
    QWERY_INSTALL_SOURCE: installSource(),
    DYLD_LIBRARY_PATH: prependPath(libDir, process.env.DYLD_LIBRARY_PATH),
    LD_LIBRARY_PATH: prependPath(libDir, process.env.LD_LIBRARY_PATH),
  },
});

if (result.error) {
  console.error(`qwery: failed to start ${platformPackage}: ${result.error.message}`);
  process.exit(1);
}
if (result.signal) process.kill(process.pid, result.signal);
process.exit(result.status ?? 1);
