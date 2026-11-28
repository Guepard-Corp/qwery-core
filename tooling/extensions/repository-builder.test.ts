import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ExtensionInstaller,
  generateSigningKeyPem,
  signingKeyFromPem,
  trustedKeyFromPem,
} from '@qwery/extension-repository';
import { ensureDevSigningKey, trustKeyInConfig } from './dev-signing-key';
import { buildRepository, listOnDemandDrivers, type OnDemandDriver } from './repository-builder';

const encoder = new TextEncoder();
const repositoryRoot = join(import.meta.dir, '..', '..');

describe('listOnDemandDrivers', () => {
  test('lists the network drivers of the workspace with the datasources they serve', () => {
    const drivers = listOnDemandDrivers(join(repositoryRoot, 'packages', 'extensions'));
    expect(drivers.map((driver) => [driver.driverId, driver.extensionIds])).toEqual([
      ['clickhouse-node.default', ['clickhouse-node']],
      ['mysql.default', ['mysql']],
      ['postgresql.default', ['postgresql', 'postgresql-supabase', 'postgresql-neon']],
    ]);
  });
});

describe('buildRepository', () => {
  let workDir: string;
  const pem = generateSigningKeyPem();
  const signingKey = signingKeyFromPem(pem);
  const driver: OnDemandDriver = {
    packageDir: '/unused',
    driverId: 'mysql.default',
    version: '1.0.0',
    entrySource: '/unused/driver.ts',
    extensionIds: ['mysql'],
  };

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'qwery-repository-builder-'));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  async function build(drivers: OnDemandDriver[], source = 'export const driverFactory = () => ({});') {
    return buildRepository({
      drivers,
      outDir: join(workDir, 'repo'),
      signingKey,
      bundle: async () => encoder.encode(source),
      now: new Date('2026-11-28T00:00:00Z'),
    });
  }

  test('publishes a repository the installer accepts', async () => {
    await build([driver]);
    const installer = new ExtensionInstaller({
      cacheDir: join(workDir, 'cache'),
      repositoryUrl: `file://${join(workDir, 'repo')}/`,
      trustedKeys: [trustedKeyFromPem(pem)],
      hostSdkApi: 1,
    });
    const installed = await installer.ensureDriver('mysql.default');
    expect(readFileSync(installed.entryPath, 'utf-8')).toContain('driverFactory');
  });

  test('keeps earlier versions in the index and is idempotent for an unchanged version', async () => {
    await build([driver]);
    await build([driver]);
    const releases = await build([{ ...driver, version: '1.1.0' }]);
    expect(releases.map((release) => release.version)).toEqual(['1.0.0', '1.1.0']);
  });

  test('refuses to republish a version with other contents', async () => {
    await build([driver]);
    await expect(build([driver], 'export const changed = 1;')).rejects.toThrow(/other contents/);
  });
});

describe('dev signing key', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'qwery-dev-key-'));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  test('is created once with owner-only permissions and stays stable', () => {
    const path = join(workDir, '.keys', 'extensions-signing.pem');
    const first = ensureDevSigningKey(path);
    expect(ensureDevSigningKey(path)).toEqual(first);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test('is trusted in the CLI configuration without dropping other settings', () => {
    const configPath = join(workDir, 'home', 'config.json');
    mkdirSync(join(workDir, 'home'));
    writeFileSync(configPath, JSON.stringify({ providers: { ollama: { id: 'ollama' } } }));
    const key = ensureDevSigningKey(join(workDir, 'key.pem'));
    trustKeyInConfig(configPath, key, 'file:///mirror/');
    trustKeyInConfig(configPath, key, undefined);
    const config = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(config.providers.ollama.id).toBe('ollama');
    expect(config.extensions).toEqual({ repository: 'file:///mirror/', trustedKeys: [key] });
  });
});
