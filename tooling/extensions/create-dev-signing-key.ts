#!/usr/bin/env bun
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DEV_SIGNING_KEY_FILE, ensureDevSigningKey, trustKeyInConfig } from './dev-signing-key';

const root = resolve(import.meta.dir, '..', '..');
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    trust: { type: 'boolean', default: false },
    repository: { type: 'string' },
  },
  strict: true,
});

const key = ensureDevSigningKey(join(root, DEV_SIGNING_KEY_FILE));
console.error(JSON.stringify(key));
if (values.trust) {
  const configPath = join(process.env.QWERY_HOME?.trim() || join(homedir(), '.qwery'), 'config.json');
  trustKeyInConfig(configPath, key, values.repository);
  console.error(`trusted key ${key.keyId} in ${configPath}`);
}
