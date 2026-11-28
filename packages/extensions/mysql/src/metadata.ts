import { type DatasourceExtension, ExtensionScope, ExtensionsRegistry } from '@qwery/extension-sdk';
import { schema } from './schema';

export const DRIVER_ID = 'mysql.default';

export const extension: DatasourceExtension = {
  id: 'mysql',
  name: 'MySQL',
  icon: '🐬',
  description: 'Connect to a MySQL database — native introspection, federated into the query engine.',
  tags: ['Databases'],
  scope: ExtensionScope.DATASOURCE,
  schema,
  drivers: [{ id: DRIVER_ID, name: 'MySQL (Node)', runtime: 'node' }],
};

export function registerMetadata(): void {
  ExtensionsRegistry.register(extension);
}

registerMetadata();
