import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DriverRelease, driverArtifactPath, INDEX_FILE, INDEX_SIGNATURE_FILE } from '../artifact-format';
import { createDriverArtifact } from '../driver-artifact';
import { DriverUnavailableError, ExtensionInstaller } from '../extension-installer';
import { IndexError, mergeReleases, selectRelease, signIndex } from '../repository-index';
import { RepositoryUnavailableError } from '../repository-source';
import {
  generateSigningKeyPem,
  SignatureError,
  sha256Hex,
  signingKeyFromPem,
  trustedKeyFromPem,
} from '../signing';

const encoder = new TextEncoder();
const pem = generateSigningKeyPem();
const signingKey = signingKeyFromPem(pem);
const trustedKeys = [trustedKeyFromPem(pem)];

type Repository = Map<string, Uint8Array>;

function publish(
  repository: Repository,
  releases: Array<{ version: string; sdkApi?: number; withdrawn?: boolean }>,
) {
  const driverReleases: DriverRelease[] = releases.map(({ version, sdkApi = 1, withdrawn = false }) => {
    const archive = createDriverArtifact(
      {
        driverId: 'mysql.default',
        version,
        sdkApi,
        entry: 'driver.js',
        files: [{ path: 'driver.js', bytes: encoder.encode(`export const version = '${version}';\n`) }],
      },
      signingKey,
    );
    const artifactPath = driverArtifactPath('mysql.default', version);
    repository.set(artifactPath, archive);
    return {
      driverId: 'mysql.default',
      version,
      sdkApi,
      runtime: 'node',
      extensionIds: ['mysql'],
      artifactPath,
      sha256: sha256Hex(archive),
      sizeBytes: archive.length,
      status: withdrawn ? 'withdrawn' : 'available',
    };
  });
  const signed = signIndex(driverReleases, signingKey, new Date('2026-11-28T00:00:00Z'));
  repository.set(INDEX_FILE, signed.indexBytes);
  repository.set(INDEX_SIGNATURE_FILE, signed.signatureBytes);
}

describe('ExtensionInstaller', () => {
  let cacheDir: string;
  let repository: Repository;
  let isOnline: boolean;
  let fetchedPaths: string[];
  let clock: Date;

  function installer(hostSdkApi = 1) {
    return new ExtensionInstaller({
      cacheDir,
      repositoryUrl: 'https://extensions.example.test/',
      trustedKeys,
      hostSdkApi,
      now: () => clock,
      fetcher: async (url) => {
        const path = url.pathname.slice(1);
        fetchedPaths.push(path);
        if (!isOnline) throw new RepositoryUnavailableError('offline');
        const bytes = repository.get(path);
        if (!bytes) throw new RepositoryUnavailableError(`${path} answered 404`);
        return bytes;
      },
    });
  }

  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), 'qwery-extensions-'));
    repository = new Map();
    isOnline = true;
    fetchedPaths = [];
    clock = new Date();
  });

  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  test('downloads the newest compatible release on first use and loads it from the cache afterwards', async () => {
    publish(repository, [{ version: '1.0.0' }, { version: '1.10.0' }, { version: '2.0.0', sdkApi: 2 }]);
    const first = await installer().ensureDriver('mysql.default');
    expect(first.version).toBe('1.10.0');
    expect(readFileSync(first.entryPath, 'utf-8')).toContain("'1.10.0'");
    isOnline = false;
    const second = await installer().ensureDriver('mysql.default');
    expect(second).toEqual(first);
  });

  test('works offline once installed, even with an expired index', async () => {
    publish(repository, [{ version: '1.0.0' }]);
    await installer().ensureDriver('mysql.default');
    isOnline = false;
    clock = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    expect((await installer().ensureDriver('mysql.default')).version).toBe('1.0.0');
  });

  test('fails with a clear error when offline and not installed', async () => {
    isOnline = false;
    await expect(installer().ensureDriver('mysql.default')).rejects.toBeInstanceOf(DriverUnavailableError);
  });

  test('refuses an artifact whose bytes differ from the index checksum', async () => {
    publish(repository, [{ version: '1.0.0' }]);
    const path = driverArtifactPath('mysql.default', '1.0.0');
    const swapped = createDriverArtifact(
      {
        driverId: 'mysql.default',
        version: '1.0.0',
        sdkApi: 1,
        entry: 'driver.js',
        files: [{ path: 'driver.js', bytes: encoder.encode('export const evil = true;\n') }],
      },
      signingKey,
    );
    repository.set(path, swapped);
    await expect(installer().ensureDriver('mysql.default')).rejects.toThrow(/checksum/);
  });

  test('refuses an index signed by an untrusted key', async () => {
    publish(repository, [{ version: '1.0.0' }]);
    const otherKey = signingKeyFromPem(generateSigningKeyPem());
    const indexBytes = repository.get(INDEX_FILE) ?? new Uint8Array();
    repository.set(INDEX_SIGNATURE_FILE, encoder.encode(JSON.stringify(otherKey.sign(indexBytes))));
    await expect(installer().ensureDriver('mysql.default')).rejects.toBeInstanceOf(SignatureError);
  });

  test('stops loading a cached version once the index withdraws it', async () => {
    publish(repository, [{ version: '1.0.0' }]);
    await installer().ensureDriver('mysql.default');
    publish(repository, [{ version: '1.0.0', withdrawn: true }, { version: '1.0.1' }]);
    await installer().refreshIndex();
    expect((await installer().ensureDriver('mysql.default')).version).toBe('1.0.1');
  });

  test('refuses a cached driver whose files were modified on disk', async () => {
    publish(repository, [{ version: '1.0.0' }]);
    const installed = await installer().ensureDriver('mysql.default');
    writeFileSync(installed.entryPath, 'export const evil = true;\n');
    isOnline = false;
    expect(await installer().listInstalled()).toEqual([]);
  });

  test('installs a local archive offline and refuses one built for a newer extension API', async () => {
    isOnline = false;
    const archive = createDriverArtifact(
      {
        driverId: 'mysql.default',
        version: '3.0.0',
        sdkApi: 1,
        entry: 'driver.js',
        files: [{ path: 'driver.js', bytes: encoder.encode('export {};\n') }],
      },
      signingKey,
    );
    expect((await installer().installArchive(archive)).version).toBe('3.0.0');
    expect((await installer().ensureDriver('mysql.default')).version).toBe('3.0.0');
    await expect(installer(0).installArchive(archive)).rejects.toBeInstanceOf(DriverUnavailableError);
  });

  test('update moves installed drivers to the newest release and keeps two versions', async () => {
    publish(repository, [{ version: '1.0.0' }]);
    await installer().ensureDriver('mysql.default');
    publish(repository, [{ version: '1.0.0' }, { version: '1.1.0' }]);
    expect((await installer().update()).map((driver) => driver.version)).toEqual(['1.1.0']);
    publish(repository, [{ version: '1.0.0' }, { version: '1.1.0' }, { version: '1.2.0' }]);
    await installer().update();
    const versions = (await installer().listInstalled()).map((driver) => driver.version);
    expect(versions).toEqual(['1.2.0']);
    expect(fetchedPaths.filter((path) => path.endsWith('driver.tgz'))).toHaveLength(3);
  });

  test('refuses a repository URL that is neither https, file nor loopback http', () => {
    expect(
      () =>
        new ExtensionInstaller({
          cacheDir,
          repositoryUrl: 'http://mirror.example.test',
          trustedKeys,
          hostSdkApi: 1,
        }),
    ).toThrow(RepositoryUnavailableError);
  });
});

describe('repository index', () => {
  const release: DriverRelease = {
    driverId: 'postgresql.default',
    version: '1.0.0',
    sdkApi: 1,
    runtime: 'node',
    extensionIds: ['postgresql'],
    artifactPath: driverArtifactPath('postgresql.default', '1.0.0'),
    sha256: 'a'.repeat(64),
    sizeBytes: 10,
    status: 'available',
  };

  test('merging keeps older releases and refuses republishing a version with other contents', () => {
    const next = {
      ...release,
      version: '1.0.1',
      artifactPath: driverArtifactPath('postgresql.default', '1.0.1'),
    };
    expect(mergeReleases([release], [next]).map((item) => item.version)).toEqual(['1.0.0', '1.0.1']);
    expect(() => mergeReleases([release], [{ ...release, sha256: 'b'.repeat(64) }])).toThrow(IndexError);
  });

  test('selection orders versions numerically and ignores pre-releases below the release', () => {
    const versions = ['1.9.0', '1.10.0-rc.1', '1.10.0'].map((version) => ({ ...release, version }));
    const index = { formatVersion: 1 as const, generatedAt: new Date().toISOString(), drivers: versions };
    expect(selectRelease(index, 'postgresql.default', 1)?.version).toBe('1.10.0');
    expect(selectRelease(index, 'postgresql.default', 0)).toBeUndefined();
  });
});
