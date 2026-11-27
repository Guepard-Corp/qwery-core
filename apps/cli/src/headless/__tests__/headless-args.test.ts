import { describe, expect, test } from 'bun:test';
import { parseCliInvocation } from '../headless-args';

describe('parseCliInvocation', () => {
  test('starts the TUI without -p', () => {
    expect(parseCliInvocation([])).toEqual({ mode: 'tui' });
    expect(parseCliInvocation(['--json'])).toEqual({ mode: 'tui' });
  });

  test('reads the prompt, repeated datasources and --json', () => {
    expect(
      parseCliInvocation(['-p', 'how many customers?', '--datasource', 'shop', '-d', 'crm', '--json']),
    ).toEqual({
      mode: 'headless',
      args: { prompt: 'how many customers?', datasources: ['shop', 'crm'], json: true },
    });
    expect(parseCliInvocation(['--prompt=count rows'])).toEqual({
      mode: 'headless',
      args: { prompt: 'count rows', datasources: [], json: false },
    });
  });

  test('rejects an empty prompt, a missing value and unknown flags', () => {
    expect(parseCliInvocation(['-p', '  '])).toMatchObject({ mode: 'invalid' });
    expect(parseCliInvocation(['-p'])).toMatchObject({ mode: 'invalid' });
    const unknown = parseCliInvocation(['-p', 'hi', '--bogus']);
    expect(unknown).toMatchObject({ mode: 'invalid' });
    expect(unknown.mode === 'invalid' && unknown.message).toContain('usage: qwery -p');
  });
});
