import { describe, expect, test } from 'bun:test';
import { versionFlagOutput } from '../version';

describe('versionFlagOutput', () => {
  test('prints the baked version when --version is passed', () => {
    expect(versionFlagOutput(['--version'], '0.2.3')).toBe('qwery 0.2.3');
  });

  test('reports a development build when no version is known', () => {
    expect(versionFlagOutput(['--version'], undefined)).toBe('qwery dev');
  });

  test('returns nothing without the flag so the TUI starts', () => {
    expect(versionFlagOutput([], '0.2.3')).toBeUndefined();
    expect(versionFlagOutput(['--verbose'], '0.2.3')).toBeUndefined();
  });
});
