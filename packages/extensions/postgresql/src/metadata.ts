import { type DatasourceExtension, ExtensionScope, ExtensionsRegistry } from '@qwery/extension-sdk';
import { schema } from './schema';

export const DRIVER_ID = 'postgresql.default';
const driver = { id: DRIVER_ID, name: 'PostgreSQL (Node)', runtime: 'node' as const };

export const extension: DatasourceExtension = {
  id: 'postgresql',
  name: 'PostgreSQL',
  icon: '🐘',
  description: 'Connect to PostgreSQL databases',
  tags: ['SQL'],
  scope: ExtensionScope.DATASOURCE,
  schema,
  docsUrl: 'https://www.postgresql.org/docs/current/libpq-connect.html',
  drivers: [driver],
};

export const supabaseExtension: DatasourceExtension = {
  id: 'postgresql-supabase',
  name: 'Supabase',
  icon: '⚡',
  description: 'Connect to Supabase databases',
  tags: ['SQL', 'SaaS'],
  scope: ExtensionScope.DATASOURCE,
  schema,
  docsUrl: 'https://supabase.com/docs/guides/database/connecting-to-postgres',
  drivers: [driver],
};

export const neonExtension: DatasourceExtension = {
  id: 'postgresql-neon',
  name: 'Neon',
  icon: '🌿',
  description: 'Connect to Neon databases',
  tags: ['SQL', 'SaaS'],
  scope: ExtensionScope.DATASOURCE,
  schema,
  docsUrl: 'https://neon.tech/docs/connect/connect-intro',
  drivers: [driver],
};

export function registerMetadata(): void {
  ExtensionsRegistry.register(extension);
  ExtensionsRegistry.register(supabaseExtension);
  ExtensionsRegistry.register(neonExtension);
}

registerMetadata();
