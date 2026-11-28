import { describe, expect, test } from 'bun:test';
import { DEFAULT_MAX_RETRIES, DEFAULT_MAX_STEPS } from '@qwery/agent-factory-sdk';
import { readAgentLimits } from '../agent-limits';

describe('readAgentLimits', () => {
  test('defaults when nothing is set (retries survive transient 429s with backoff)', () => {
    expect(readAgentLimits({})).toEqual({
      maxSteps: DEFAULT_MAX_STEPS,
      maxRetries: DEFAULT_MAX_RETRIES,
      logReportText: false,
    });
  });

  test('honors valid overrides', () => {
    expect(
      readAgentLimits({ QWERY_MAX_STEPS: '7', QWERY_MAX_RETRIES: '8', QWERY_DEBUG_REPORT_TEXT: 'on' }),
    ).toEqual({ maxSteps: 7, maxRetries: 8, logReportText: true });
  });

  test('a non-truthy debug flag does not enable the report text', () => {
    expect(readAgentLimits({ QWERY_DEBUG_REPORT_TEXT: '0' }).logReportText).toBe(false);
  });

  test('zero retries disables retrying', () => {
    expect(readAgentLimits({ QWERY_MAX_RETRIES: '0' }).maxRetries).toBe(0);
  });

  test('falls back to defaults on garbage or negative values', () => {
    const limits = readAgentLimits({ QWERY_MAX_STEPS: '-1', QWERY_MAX_RETRIES: 'abc' });
    expect(limits.maxSteps).toBe(DEFAULT_MAX_STEPS);
    expect(limits.maxRetries).toBe(DEFAULT_MAX_RETRIES);
    expect(readAgentLimits({ QWERY_MAX_RETRIES: '-3' }).maxRetries).toBe(DEFAULT_MAX_RETRIES);
  });
});
