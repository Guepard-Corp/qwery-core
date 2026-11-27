import { describe, expect, test } from 'bun:test';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { qweryDatabasePath, qweryHome } from '../qwery-home';

describe('qweryHome', () => {
  test('defaults to ~/.qwery', () => {
    expect(qweryHome({})).toBe(join(homedir(), '.qwery'));
  });

  test('honours QWERY_HOME and ignores a blank value', () => {
    expect(qweryHome({ QWERY_HOME: '/tmp/qwery-scratch' })).toBe('/tmp/qwery-scratch');
    expect(qweryHome({ QWERY_HOME: '  ' })).toBe(join(homedir(), '.qwery'));
  });
});

describe('qweryDatabasePath', () => {
  test('lives under QWERY_HOME unless QWERY_DB_PATH overrides it', () => {
    expect(qweryDatabasePath({ QWERY_HOME: '/q' })).toBe('/q/qwery.sqlite');
    expect(qweryDatabasePath({ QWERY_HOME: '/q', QWERY_DB_PATH: '/db.sqlite' })).toBe('/db.sqlite');
  });
});
