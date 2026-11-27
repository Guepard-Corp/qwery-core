#!/usr/bin/env bun
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { PLACEHOLDER_SHA256, renderFormula, type TarballChecksums } from './homebrew-formula';
import { CLI_TARGETS, normalizeVersion } from './npm-packaging';

const ROOT = join(import.meta.dir, '..');

const { values } = parseArgs({
  options: {
    version: { type: 'string' },
    tarballs: { type: 'string', default: join(ROOT, 'dist-release') },
    out: { type: 'string', default: join(ROOT, 'packaging', 'homebrew', 'qwery.rb') },
    'allow-missing': { type: 'boolean', default: false },
  },
});

const rootVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).version as string;
const version = normalizeVersion(values.version ?? rootVersion);

function sha256Of(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const checksums: TarballChecksums = {};
for (const target of CLI_TARGETS) {
  const tarball = join(values.tarballs, `${target.releaseName}.tar.gz`);
  if (existsSync(tarball)) {
    checksums[target.releaseName] = sha256Of(tarball);
  } else if (values['allow-missing']) {
    console.error(`warning: ${tarball} is missing, writing a placeholder sha256`);
    checksums[target.releaseName] = PLACEHOLDER_SHA256;
  } else {
    throw new Error(`missing release tarball ${tarball} (pass --allow-missing for placeholders)`);
  }
}

writeFileSync(values.out, renderFormula(version, checksums));
console.log(`wrote ${values.out} for ${version}`);
