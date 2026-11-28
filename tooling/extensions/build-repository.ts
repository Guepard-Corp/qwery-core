#!/usr/bin/env bun
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { signingKeyFromPem } from '@qwery/extension-repository';
import { DEV_SIGNING_KEY_FILE } from './dev-signing-key';
import { buildRepository, bunDriverBundler, listOnDemandDrivers } from './repository-builder';

const root = resolve(import.meta.dir, '..', '..');
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    out: { type: 'string', default: join(root, 'dist-extensions') },
    key: { type: 'string' },
  },
  strict: true,
});

const keyFile =
  values.key ?? process.env.QWERY_EXTENSIONS_SIGNING_KEY_FILE ?? join(root, DEV_SIGNING_KEY_FILE);
const signingKey = signingKeyFromPem(readFileSync(keyFile, 'utf-8'));
const releases = await buildRepository({
  drivers: listOnDemandDrivers(join(root, 'packages', 'extensions')),
  outDir: resolve(values.out ?? 'dist-extensions'),
  signingKey,
  bundle: bunDriverBundler,
  now: new Date(),
});
for (const release of releases) {
  console.error(`${release.driverId}@${release.version}  ${release.sizeBytes} bytes  ${release.sha256}`);
}
console.error(`signed with key ${signingKey.keyId} into ${values.out}`);
