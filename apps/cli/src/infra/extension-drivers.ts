import { join } from 'node:path';
import type { UserConfig } from '@qwery/domain';
import {
  DEFAULT_REPOSITORY_URL,
  ExtensionInstaller,
  type ExtensionInstallerOptions,
  type InstalledDriver,
  RELEASE_TRUSTED_KEYS,
  type TrustedKey,
  trustedKeySchema,
} from '@qwery/extension-repository';
import {
  type DatasourceDriverRegistration,
  type DriverFactory,
  datasources as driverRegistry,
  EXTENSION_SDK_API,
} from '@qwery/extension-sdk';
import { qweryHome } from './qwery-home';

export interface DriverResolver {
  resolve(driverId: string): Promise<DatasourceDriverRegistration | undefined>;
}

export interface DriverInstaller {
  ensureDriver(driverId: string): Promise<InstalledDriver>;
}

export type DriverModuleImporter = (entryPath: string) => Promise<Record<string, unknown>>;

export class DriverLoadError extends Error {
  override readonly name = 'DriverLoadError';
}

export function trustedKeysOf(config: UserConfig): TrustedKey[] {
  const configured = (config.extensions?.trustedKeys ?? []).flatMap((candidate) => {
    const parsed = trustedKeySchema.safeParse(candidate);
    return parsed.success ? [parsed.data] : [];
  });
  return [...RELEASE_TRUSTED_KEYS, ...configured];
}

export function installerOptionsOf(
  config: UserConfig,
  env: NodeJS.ProcessEnv = process.env,
): ExtensionInstallerOptions {
  return {
    cacheDir: join(qweryHome(env), 'extensions'),
    repositoryUrl: config.extensions?.repository ?? DEFAULT_REPOSITORY_URL,
    trustedKeys: trustedKeysOf(config),
    hostSdkApi: EXTENSION_SDK_API,
  };
}

export function createExtensionInstaller(config: UserConfig, env: NodeJS.ProcessEnv = process.env) {
  return new ExtensionInstaller(installerOptionsOf(config, env));
}

function factoryOf(module: Record<string, unknown>): DriverFactory | undefined {
  const candidate = module.driverFactory ?? module.default;
  return typeof candidate === 'function' ? (candidate as DriverFactory) : undefined;
}

export function createDriverResolver(deps: {
  installer: () => DriverInstaller;
  importModule?: DriverModuleImporter;
}): DriverResolver {
  const importModule: DriverModuleImporter =
    deps.importModule ?? ((entryPath) => import(entryPath) as Promise<Record<string, unknown>>);
  const loads = new Map<string, Promise<DatasourceDriverRegistration>>();

  async function download(driverId: string): Promise<DatasourceDriverRegistration> {
    const installed = await deps.installer().ensureDriver(driverId);
    const factory = factoryOf(await importModule(installed.entryPath));
    if (!factory) throw new DriverLoadError(`${driverId}@${installed.version} exports no driver factory`);
    driverRegistry.registerDriver(driverId, factory, 'node');
    const registration = driverRegistry.getDriverRegistration(driverId);
    if (!registration) throw new DriverLoadError(`${driverId} could not be registered`);
    return registration;
  }

  return {
    async resolve(driverId) {
      const registered = driverRegistry.getDriverRegistration(driverId);
      if (registered) return registered;
      let load = loads.get(driverId);
      if (!load) {
        load = download(driverId).finally(() => loads.delete(driverId));
        loads.set(driverId, load);
      }
      return load;
    },
  };
}
