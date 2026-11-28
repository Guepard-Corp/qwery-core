import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDriverArtifact,
  DEFAULT_REPOSITORY_URL,
  DriverUnavailableError,
  driverArtifactPath,
  generateSigningKeyPem,
  INDEX_FILE,
  INDEX_SIGNATURE_FILE,
  type InstalledDriver,
  RELEASE_TRUSTED_KEYS,
  sha256Hex,
  signIndex,
  signingKeyFromPem,
  trustedKeyFromPem,
} from '@qwery/extension-repository';
import { datasources as driverRegistry, EXTENSION_SDK_API } from '@qwery/extension-sdk';
import {
  createDriverResolver,
  createExtensionInstaller,
  type DriverInstaller,
  DriverLoadError,
  installerOptionsOf,
  trustedKeysOf,
} from '../extension-drivers';

const encoder = new TextEncoder();
let workDir: string;
let driverCounter = 0;

function uniqueDriverId(): string {
  driverCounter += 1;
  return `test-on-demand-${process.pid}-${driverCounter}.default`;
}

function writeDriverModule(source: string): InstalledDriver {
  const entryPath = join(workDir, `driver-${driverCounter}.js`);
  writeFileSync(entryPath, source);
  return { driverId: 'unused', version: '1.0.0', sdkApi: 1, entryPath };
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'qwery-extension-drivers-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('createDriverResolver', () => {
  test('returns a driver already registered without touching the installer', async () => {
    const driverId = uniqueDriverId();
    const registration = driverRegistry.registerDriver(driverId, () => ({}) as never, 'node');
    let installerCalls = 0;
    const resolver = createDriverResolver({
      installer: () => {
        installerCalls += 1;
        throw new Error('not expected');
      },
    });
    expect((await resolver.resolve(driverId))?.id).toBe(driverId);
    expect(installerCalls).toBe(0);
    registration.dispose();
  });

  test('downloads, imports and registers a missing driver once for concurrent callers', async () => {
    const driverId = uniqueDriverId();
    const installed = writeDriverModule(
      'export const driverFactory = () => ({ testConnection: async () => {} });\n',
    );
    let ensureCalls = 0;
    const installer: DriverInstaller = {
      ensureDriver: async () => {
        ensureCalls += 1;
        return installed;
      },
    };
    const resolver = createDriverResolver({ installer: () => installer });
    const [first, second] = await Promise.all([resolver.resolve(driverId), resolver.resolve(driverId)]);
    expect(first?.id).toBe(driverId);
    expect(second?.id).toBe(driverId);
    expect(ensureCalls).toBe(1);
    expect(driverRegistry.getDriverRegistration(driverId)?.runtime).toBe('node');
  });

  test('refuses a module that exports no driver factory and lets a later call retry', async () => {
    const driverId = uniqueDriverId();
    const installed = writeDriverModule('export const notAFactory = 1;\n');
    const resolver = createDriverResolver({ installer: () => ({ ensureDriver: async () => installed }) });
    await expect(resolver.resolve(driverId)).rejects.toBeInstanceOf(DriverLoadError);
    await expect(resolver.resolve(driverId)).rejects.toBeInstanceOf(DriverLoadError);
  });

  test('passes the installer error through when the driver cannot be obtained', async () => {
    const resolver = createDriverResolver({
      installer: () => ({
        ensureDriver: async () => {
          throw new DriverUnavailableError(
            'mysql.default is not installed and the repository is unreachable',
          );
        },
      }),
    });
    await expect(resolver.resolve(uniqueDriverId())).rejects.toThrow(/repository is unreachable/);
  });
});

describe('createExtensionInstaller', () => {
  test('uses the configured mirror and trusted keys and downloads into QWERY_HOME', async () => {
    const pem = generateSigningKeyPem();
    const signingKey = signingKeyFromPem(pem);
    const repositoryDir = join(workDir, 'mirror');
    const archive = createDriverArtifact(
      {
        driverId: 'mysql.default',
        version: '1.0.0',
        sdkApi: 1,
        entry: 'driver.js',
        files: [{ path: 'driver.js', bytes: encoder.encode('export const driverFactory = () => ({});\n') }],
      },
      signingKey,
    );
    const artifactPath = driverArtifactPath('mysql.default', '1.0.0');
    const signed = signIndex(
      [
        {
          driverId: 'mysql.default',
          version: '1.0.0',
          sdkApi: 1,
          runtime: 'node',
          extensionIds: ['mysql'],
          artifactPath,
          sha256: sha256Hex(archive),
          sizeBytes: archive.length,
          status: 'available',
        },
      ],
      signingKey,
      new Date(),
    );
    mkdirSync(join(repositoryDir, 'drivers', 'mysql.default', '1.0.0'), { recursive: true });
    writeFileSync(join(repositoryDir, artifactPath), archive);
    writeFileSync(join(repositoryDir, INDEX_FILE), signed.indexBytes);
    writeFileSync(join(repositoryDir, INDEX_SIGNATURE_FILE), signed.signatureBytes);
    const installer = createExtensionInstaller(
      {
        providers: {},
        extensions: { repository: `file://${repositoryDir}/`, trustedKeys: [trustedKeyFromPem(pem)] },
      },
      { QWERY_HOME: join(workDir, 'home') },
    );
    const installed = await installer.ensureDriver('mysql.default');
    expect(
      installed.entryPath.startsWith(join(workDir, 'home', 'extensions', 'drivers', 'mysql.default')),
    ).toBe(true);
  });

  test('defaults to the Guepard repository and the release keys', () => {
    const options = installerOptionsOf({ providers: {} }, { QWERY_HOME: join(workDir, 'home') });
    expect(options.repositoryUrl).toBe(DEFAULT_REPOSITORY_URL);
    expect(options.trustedKeys).toEqual([...RELEASE_TRUSTED_KEYS]);
    expect(options.cacheDir).toBe(join(workDir, 'home', 'extensions'));
    expect(options.hostSdkApi).toBe(EXTENSION_SDK_API);
  });

  test('ignores malformed trusted keys from the configuration', () => {
    const valid = trustedKeyFromPem(generateSigningKeyPem());
    const keys = trustedKeysOf({
      providers: {},
      extensions: { trustedKeys: [valid, { keyId: '', publicKey: 'x' }] },
    });
    expect(keys).toEqual([valid]);
  });
});
