import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LAUNCHER = join(import.meta.dir, '..', '..', 'packaging', 'npm', 'qwery', 'bin', 'qwery.js');
const platformPackage = `@qwery/cli-${process.platform}-${process.arch}`;
const roots: string[] = [];

function installLauncher(prefix = ''): string {
  const tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'qwery-launcher-')));
  roots.push(tempDir);
  const root = join(tempDir, prefix);
  const binDir = join(root, 'node_modules', 'qwery', 'bin');
  mkdirSync(binDir, { recursive: true });
  cpSync(LAUNCHER, join(binDir, 'qwery.js'));
  writeFileSync(join(root, 'node_modules', 'qwery', 'package.json'), '{"name":"qwery","type":"module"}');
  return root;
}

function installFakeBinary(root: string, script: string): void {
  const libDir = join(root, 'node_modules', platformPackage, 'lib');
  mkdirSync(libDir, { recursive: true });
  writeFileSync(join(root, 'node_modules', platformPackage, 'package.json'), `{"name":"${platformPackage}"}`);
  writeFileSync(join(libDir, 'qwery-bin'), `#!/bin/sh\n${script}\n`);
  chmodSync(join(libDir, 'qwery-bin'), 0o755);
}

function runLauncher(root: string, args: string[]) {
  return Bun.spawnSync(['node', join(root, 'node_modules', 'qwery', 'bin', 'qwery.js'), ...args]);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('qwery npm launcher', () => {
  test('runs the platform binary with its arguments and the bundled lib dir on the loader path', () => {
    const root = installLauncher();
    installFakeBinary(root, 'echo "$@"; echo "$LD_LIBRARY_PATH"; echo "$QWERY_INSTALL_SOURCE"');
    const result = runLauncher(root, ['--version']);
    const [args, libraryPath, source] = result.stdout.toString().trim().split('\n');
    expect(result.exitCode).toBe(0);
    expect(args).toBe('--version');
    expect(source).toBe('npm');
    expect(libraryPath?.startsWith(join(root, 'node_modules', platformPackage, 'lib'))).toBe(true);
  });

  test('marks a global Bun install as managed by Bun', () => {
    const root = installLauncher(join('.bun', 'install', 'global'));
    installFakeBinary(root, 'echo "$QWERY_INSTALL_SOURCE"');
    expect(runLauncher(root, []).stdout.toString().trim()).toBe('bun');
  });

  test('propagates the exit code of the binary', () => {
    const root = installLauncher();
    installFakeBinary(root, 'exit 7');
    expect(runLauncher(root, []).exitCode).toBe(7);
  });

  test('fails with a hint when the platform package is missing', () => {
    const root = installLauncher();
    const result = runLauncher(root, ['--version']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(`${platformPackage} is not installed`);
  });
});
