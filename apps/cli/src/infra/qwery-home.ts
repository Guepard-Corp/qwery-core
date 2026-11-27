import { homedir } from 'node:os';
import { join } from 'node:path';

export function qweryHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.QWERY_HOME?.trim();
  return configured && configured.length > 0 ? configured : join(homedir(), '.qwery');
}

export function qweryDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.QWERY_DB_PATH ?? join(qweryHome(env), 'qwery.sqlite');
}
