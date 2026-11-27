import { describe, expect, test } from 'bun:test';
import {
  type ModelVisibilityConfig,
  resolveConfiguredVisibility,
  resolveUserColumnTags,
} from '../model-visibility-config';
import type { UserConfig } from '../provider';

describe('resolveConfiguredVisibility', () => {
  test('an empty config is strict with the default maxGroups', () => {
    expect(resolveConfiguredVisibility({})).toEqual({ level: 'A', maxGroups: 20, minGroupSize: 5 });
  });

  test('grouped with a custom maxGroups', () => {
    expect(resolveConfiguredVisibility({ modelVisibility: 'grouped', maxGroups: 40 })).toEqual({
      level: 'B',
      maxGroups: 40,
      minGroupSize: 5,
    });
  });

  test('a datasource override may tighten the level', () => {
    const config: ModelVisibilityConfig = {
      modelVisibility: 'grouped',
      datasourceVisibility: { hr: { modelVisibility: 'strict' } },
    };
    expect(resolveConfiguredVisibility(config, ['sales', 'hr']).level).toBe('A');
    expect(resolveConfiguredVisibility(config, ['sales']).level).toBe('B');
  });

  test('a datasource override cannot loosen the level or raise maxGroups', () => {
    const config: ModelVisibilityConfig = {
      modelVisibility: 'strict',
      maxGroups: 10,
      datasourceVisibility: { sales: { modelVisibility: 'grouped', maxGroups: 90 } },
    };
    expect(resolveConfiguredVisibility(config, ['sales'])).toEqual({
      level: 'A',
      maxGroups: 10,
      minGroupSize: 5,
    });
  });

  test('a datasource override may lower maxGroups', () => {
    const config: ModelVisibilityConfig = {
      modelVisibility: 'grouped',
      datasourceVisibility: { sales: { maxGroups: 5 } },
    };
    expect(resolveConfiguredVisibility(config, ['sales'])).toEqual({
      level: 'B',
      maxGroups: 5,
      minGroupSize: 5,
    });
  });

  test('unknown or malformed values fail closed', () => {
    const tampered = { modelVisibility: 'open', maxGroups: '1000', datasourceVisibility: 'x' } as unknown;
    expect(resolveConfiguredVisibility(tampered as ModelVisibilityConfig, ['sales'])).toEqual({
      level: 'A',
      maxGroups: 20,
      minGroupSize: 5,
    });
  });

  test('an out-of-range maxGroups is clamped to 100', () => {
    expect(resolveConfiguredVisibility({ modelVisibility: 'grouped', maxGroups: 1000 }).maxGroups).toBe(100);
  });

  test('UserConfig carries the visibility settings', () => {
    const config: UserConfig = { providers: {}, modelVisibility: 'grouped', maxGroups: 3 };
    expect(resolveConfiguredVisibility(config)).toEqual({ level: 'B', maxGroups: 3, minGroupSize: 5 });
  });

  test('a prototype key never resolves to an override', () => {
    const config: ModelVisibilityConfig = { modelVisibility: 'grouped', datasourceVisibility: {} };
    expect(resolveConfiguredVisibility(config, ['__proto__', 'constructor']).level).toBe('B');
  });
});

describe('resolveUserColumnTags', () => {
  test('collects well-formed tags of the attached datasources only', () => {
    const config = {
      datasourceVisibility: {
        sales: { columnTags: [{ table: 't', column: 'nick', sensitive: true }, { table: 't' }] },
        hr: { columnTags: [{ table: 'staff', column: 'salary', sensitive: true }] },
      },
    } as ModelVisibilityConfig;
    expect(resolveUserColumnTags(config, ['sales'])).toEqual([
      { datasourceId: 'sales', table: 't', column: 'nick', sensitive: true },
    ]);
  });

  test('no override means no tag', () => {
    expect(resolveUserColumnTags({}, ['sales'])).toEqual([]);
  });
});

describe('minGroupSize in the CLI config', () => {
  test('the configured minimum group size is read and clamped', () => {
    expect(resolveConfiguredVisibility({ modelVisibility: 'grouped', minGroupSize: 8 }).minGroupSize).toBe(8);
    expect(resolveConfiguredVisibility({ modelVisibility: 'grouped', minGroupSize: 1 }).minGroupSize).toBe(2);
  });

  test('a datasource override may raise the minimum group size but not lower it', () => {
    const config: ModelVisibilityConfig = {
      modelVisibility: 'grouped',
      minGroupSize: 6,
      datasourceVisibility: { hr: { minGroupSize: 20 }, sales: { minGroupSize: 2 } },
    };
    expect(resolveConfiguredVisibility(config, ['hr']).minGroupSize).toBe(20);
    expect(resolveConfiguredVisibility(config, ['sales']).minGroupSize).toBe(6);
  });
});
