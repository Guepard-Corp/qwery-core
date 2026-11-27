import { DEFAULT_MAX_RETRIES, DEFAULT_MAX_STEPS } from '@qwery/agent-factory-sdk';

export interface AgentLimits {
  maxSteps: number;
  maxRetries: number;
  logReportText: boolean;
}

type Env = Record<string, string | undefined>;

export function parseMaxSteps(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_STEPS;
}

export function parseMaxRetries(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_MAX_RETRIES;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_MAX_RETRIES;
}

export function parseFlag(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

export function readAgentLimits(env: Env): AgentLimits {
  return {
    maxSteps: parseMaxSteps(env.QWERY_MAX_STEPS),
    maxRetries: parseMaxRetries(env.QWERY_MAX_RETRIES),
    logReportText: parseFlag(env.QWERY_DEBUG_REPORT_TEXT),
  };
}
