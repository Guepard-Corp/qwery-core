import { datasources } from '@qwery/extension-sdk';
import { driverFactory } from './driver';
import { DRIVER_ID } from './metadata';

export { buildClickHouseConfig, driverFactory } from './driver';
export { DRIVER_ID, extension, registerMetadata } from './metadata';
export { type ClickHouseConfig, schema } from './schema';

export function register(): void {
  datasources.registerDriver(DRIVER_ID, driverFactory, 'node');
}

register();
