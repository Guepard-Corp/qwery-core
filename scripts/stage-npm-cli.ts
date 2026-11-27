#!/usr/bin/env bun
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  CLI_TARGETS,
  type CliTarget,
  cliLauncherManifest,
  cliPlatformManifest,
  cliPlatformPackageName,
  normalizeVersion,
  stagedDirectoryName,
} from './npm-packaging';

const ROOT = join(import.meta.dir, '..');

const { values } = parseArgs({
  options: {
    version: { type: 'string' },
    tarballs: { type: 'string', default: join(ROOT, 'dist-release') },
    out: { type: 'string', default: join(ROOT, 'dist-npm') },
    platform: { type: 'string', multiple: true },
  },
});

const rootVersion = (await Bun.file(join(ROOT, 'package.json')).json()).version as string;
const version = normalizeVersion(values.version ?? rootVersion);
const outDir = values.out;

function selectedTargets(platforms: string[] | undefined): CliTarget[] {
  if (!platforms) return [...CLI_TARGETS];
  return platforms.map((platform) => {
    const target = CLI_TARGETS.find((candidate) => `${candidate.os}-${candidate.cpu}` === platform);
    if (!target) throw new Error(`unknown platform ${platform}`);
    return target;
  });
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function stagePlatformPackage(target: CliTarget): string {
  const tarball = join(values.tarballs, `${target.releaseName}.tar.gz`);
  if (!existsSync(tarball)) throw new Error(`missing release tarball ${tarball}`);
  const extractDir = mkdtempSync(join(tmpdir(), 'qwery-cli-'));
  try {
    execFileSync('tar', ['-xzf', tarball, '-C', extractDir]);
    const releaseLib = join(extractDir, target.releaseName, 'lib');
    const name = cliPlatformPackageName(target);
    const packageDir = join(outDir, stagedDirectoryName(name));
    rmSync(packageDir, { recursive: true, force: true });
    mkdirSync(join(packageDir, 'lib'), { recursive: true });
    for (const file of readdirSync(releaseLib)) {
      if (file === 'qwery-bin' || file.startsWith('libduckdb.')) {
        cpSync(join(releaseLib, file), join(packageDir, 'lib', file));
      }
    }
    if (!existsSync(join(packageDir, 'lib', 'qwery-bin'))) {
      throw new Error(`${tarball} has no lib/qwery-bin`);
    }
    cpSync(join(ROOT, 'LICENCE'), join(packageDir, 'LICENSE'));
    writeFileSync(
      join(packageDir, 'README.md'),
      `# ${name}\n\nThe qwery CLI binary for ${target.os}-${target.cpu}. Install \`qwery\` instead.\n`,
    );
    writeJson(join(packageDir, 'package.json'), cliPlatformManifest(target, version));
    return stagedDirectoryName(name);
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}

function stageLauncherPackage(): string {
  const packageDir = join(outDir, 'qwery');
  rmSync(packageDir, { recursive: true, force: true });
  cpSync(join(ROOT, 'packaging', 'npm', 'qwery'), packageDir, { recursive: true });
  cpSync(join(ROOT, 'LICENCE'), join(packageDir, 'LICENSE'));
  writeJson(join(packageDir, 'package.json'), cliLauncherManifest(version));
  return 'qwery';
}

mkdirSync(outDir, { recursive: true });
const staged = [...selectedTargets(values.platform).map(stagePlatformPackage), stageLauncherPackage()];
writeFileSync(join(outDir, 'cli.txt'), `${staged.join('\n')}\n`);
console.log(`staged ${staged.join(', ')} at ${version} in ${outDir}`);
