import { readFile } from 'node:fs/promises';
import type { InstalledDriver } from '@qwery/extension-repository';

export type ExtensionsAction =
  | { action: 'list' }
  | { action: 'update' }
  | { action: 'install'; archivePath: string }
  | { action: 'fetch'; driverId: string };

export interface ExtensionsManager {
  listInstalled(): Promise<InstalledDriver[]>;
  update(): Promise<InstalledDriver[]>;
  installArchive(archive: Uint8Array): Promise<InstalledDriver>;
  ensureDriver(driverId: string): Promise<InstalledDriver>;
}

export interface ExtensionsOutcome {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export const EXTENSIONS_USAGE = 'usage: qwery extensions <list | update | install <driver-id | driver.tgz>>';

export function parseExtensionsArgs(args: readonly string[]): ExtensionsAction | { invalid: string } {
  const [command, ...rest] = args;
  if (command === 'list' && rest.length === 0) return { action: 'list' };
  if (command === 'update' && rest.length === 0) return { action: 'update' };
  const [target] = rest;
  if (command === 'install' && rest.length === 1 && target) {
    return target.endsWith('.tgz')
      ? { action: 'install', archivePath: target }
      : { action: 'fetch', driverId: target };
  }
  return { invalid: EXTENSIONS_USAGE };
}

function describe(drivers: readonly InstalledDriver[]): string {
  if (drivers.length === 0) return 'no extension driver installed\n';
  return drivers.map((driver) => `${driver.driverId}\t${driver.version}\n`).join('');
}

export async function runExtensionsCommand(
  action: ExtensionsAction,
  managerOf: () => ExtensionsManager,
  readArchive: (path: string) => Promise<Uint8Array> = async (path) => new Uint8Array(await readFile(path)),
): Promise<ExtensionsOutcome> {
  try {
    const manager = managerOf();
    if (action.action === 'list')
      return { stdout: describe(await manager.listInstalled()), stderr: '', exitCode: 0 };
    if (action.action === 'update')
      return { stdout: describe(await manager.update()), stderr: '', exitCode: 0 };
    const installed =
      action.action === 'fetch'
        ? await manager.ensureDriver(action.driverId)
        : await manager.installArchive(await readArchive(action.archivePath));
    return { stdout: `installed ${installed.driverId} ${installed.version}\n`, stderr: '', exitCode: 0 };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { stdout: '', stderr: `qwery extensions: ${message}\n`, exitCode: 1 };
  }
}
