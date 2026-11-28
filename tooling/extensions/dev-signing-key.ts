import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { generateSigningKeyPem, type TrustedKey, trustedKeyFromPem } from '@qwery/extension-repository';

export const DEV_SIGNING_KEY_FILE = join('.keys', 'extensions-signing.pem');

export function ensureDevSigningKey(path: string): TrustedKey {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path, generateSigningKeyPem(), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return trustedKeyFromPem(readFileSync(path, 'utf-8'));
}

interface ExtensionsSection {
  repository?: string;
  trustedKeys?: TrustedKey[];
}

function readConfigOrDefault(configPath: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { providers: {} };
    throw error;
  }
}

export function trustKeyInConfig(configPath: string, key: TrustedKey, repository: string | undefined): void {
  const config = readConfigOrDefault(configPath);
  const extensions = (config.extensions ?? {}) as ExtensionsSection;
  const others = (extensions.trustedKeys ?? []).filter((trusted) => trusted.keyId !== key.keyId);
  config.extensions = {
    ...extensions,
    ...(repository ? { repository } : {}),
    trustedKeys: [...others, key],
  };
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}
