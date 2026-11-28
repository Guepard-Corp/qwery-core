import { describe, expect, test } from 'bun:test';
import { type InstalledDriver, SignatureError } from '@qwery/extension-repository';
import { parseCliInvocation } from '../../headless/headless-args';
import { type ExtensionsManager, parseExtensionsArgs, runExtensionsCommand } from '../extensions-command';

const postgres: InstalledDriver = {
  driverId: 'postgresql.default',
  version: '1.2.0',
  sdkApi: 1,
  entryPath: '/cache/postgresql.default/1.2.0/driver.js',
};

function manager(overrides: Partial<ExtensionsManager> = {}): ExtensionsManager {
  return {
    listInstalled: async () => [postgres],
    update: async () => [postgres],
    installArchive: async () => postgres,
    ensureDriver: async () => postgres,
    ...overrides,
  };
}

describe('parseExtensionsArgs', () => {
  test('accepts list, update and install with one archive', () => {
    expect(parseExtensionsArgs(['list'])).toEqual({ action: 'list' });
    expect(parseExtensionsArgs(['update'])).toEqual({ action: 'update' });
    expect(parseExtensionsArgs(['install', 'driver.tgz'])).toEqual({
      action: 'install',
      archivePath: 'driver.tgz',
    });
  });

  test('treats an install target that is not an archive as a driver id to download', () => {
    expect(parseExtensionsArgs(['install', 'postgresql.default'])).toEqual({
      action: 'fetch',
      driverId: 'postgresql.default',
    });
  });

  test('refuses anything else with the usage', () => {
    expect(parseExtensionsArgs([])).toHaveProperty('invalid');
    expect(parseExtensionsArgs(['install'])).toHaveProperty('invalid');
    expect(parseExtensionsArgs(['list', 'extra'])).toHaveProperty('invalid');
  });

  test('is reached from the top-level invocation', () => {
    expect(parseCliInvocation(['extensions', 'list'])).toEqual({
      mode: 'extensions',
      action: { action: 'list' },
    });
    expect(parseCliInvocation(['extensions', 'nope']).mode).toBe('invalid');
  });
});

describe('runExtensionsCommand', () => {
  test('lists installed drivers', async () => {
    const outcome = await runExtensionsCommand({ action: 'list' }, () => manager());
    expect(outcome).toEqual({ stdout: 'postgresql.default\t1.2.0\n', stderr: '', exitCode: 0 });
  });

  test('says so when nothing is installed', async () => {
    const outcome = await runExtensionsCommand({ action: 'update' }, () =>
      manager({ update: async () => [] }),
    );
    expect(outcome.stdout).toBe('no extension driver installed\n');
  });

  test('installs a local archive', async () => {
    let received: Uint8Array | undefined;
    const outcome = await runExtensionsCommand(
      { action: 'install', archivePath: 'driver.tgz' },
      () =>
        manager({
          installArchive: async (archive) => {
            received = archive;
            return postgres;
          },
        }),
      async () => new Uint8Array([1, 2, 3]),
    );
    expect(outcome.stdout).toBe('installed postgresql.default 1.2.0\n');
    expect(received).toEqual(new Uint8Array([1, 2, 3]));
  });

  test('downloads a driver by id ahead of offline use', async () => {
    let requested: string | undefined;
    const outcome = await runExtensionsCommand({ action: 'fetch', driverId: 'postgresql.default' }, () =>
      manager({
        ensureDriver: async (driverId) => {
          requested = driverId;
          return postgres;
        },
      }),
    );
    expect(requested).toBe('postgresql.default');
    expect(outcome.stdout).toBe('installed postgresql.default 1.2.0\n');
  });

  test('reports a refused archive as a user error', async () => {
    const outcome = await runExtensionsCommand(
      { action: 'install', archivePath: 'driver.tgz' },
      () =>
        manager({
          installArchive: async () => {
            throw new SignatureError('signed by an untrusted key (abc)');
          },
        }),
      async () => new Uint8Array(),
    );
    expect(outcome).toEqual({
      stdout: '',
      stderr: 'qwery extensions: signed by an untrusted key (abc)\n',
      exitCode: 1,
    });
  });

  test('reports an unusable repository setting', async () => {
    const outcome = await runExtensionsCommand({ action: 'list' }, () => {
      throw new Error('an extension repository must be https://, file:// or http on loopback');
    });
    expect(outcome.exitCode).toBe(1);
  });
});
