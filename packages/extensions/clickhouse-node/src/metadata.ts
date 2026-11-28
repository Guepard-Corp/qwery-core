import { type DatasourceExtension, ExtensionScope, ExtensionsRegistry } from '@qwery/extension-sdk';
import { schema } from './schema';

export const DRIVER_ID = 'clickhouse-node.default';

export const extension: DatasourceExtension = {
  id: 'clickhouse-node',
  name: 'ClickHouse',
  icon: '🟡',
  description: 'Connect to a ClickHouse server and query it natively via the HTTP client.',
  tags: ['Databases'],
  scope: ExtensionScope.DATASOURCE,
  schema,
  drivers: [{ id: DRIVER_ID, name: 'ClickHouse (Node)', runtime: 'node' }],
};

export function registerMetadata(): void {
  ExtensionsRegistry.register(extension);
}

registerMetadata();
