import { datasources } from '@qwery/extension-sdk';
import { driverFactory } from './driver';
import { DRIVER_ID } from './metadata';

export { buildMysqlAttachDsn, buildMysqlConfig, catalogNameFor, driverFactory } from './driver';
export { DRIVER_ID, extension, registerMetadata } from './metadata';
export { type MysqlConfig, schema } from './schema';

export function register(): void {
  datasources.registerDriver(DRIVER_ID, driverFactory, 'node');
}

register();
