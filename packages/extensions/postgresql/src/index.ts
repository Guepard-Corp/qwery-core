import { datasources } from '@qwery/extension-sdk';
import { driverFactory } from './driver';
import { DRIVER_ID } from './metadata';

export { driverFactory } from './driver';
export { DRIVER_ID, extension, neonExtension, registerMetadata, supabaseExtension } from './metadata';
export { type PostgresConfig, schema } from './schema';

export function register(): void {
  datasources.registerDriver(DRIVER_ID, driverFactory, 'node');
}

register();
