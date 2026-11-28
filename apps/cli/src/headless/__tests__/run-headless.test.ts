import { describe, expect, test } from 'bun:test';
import type { ConfigStore, Datasource, LLMProvider, ToolEvent } from '@qwery/domain';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import type { AttachState } from '../../infra/datasources';
import type { HeadlessArgs } from '../headless-args';
import {
  EXIT_OK,
  EXIT_RUNTIME_ERROR,
  EXIT_USER_ERROR,
  type HeadlessServices,
  runHeadless,
  summarizeToolEvent,
} from '../run-headless';

function textModel(text: string): LLMProvider {
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: text },
          { type: 'text-end', id: 't' },
          {
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        ],
      }) as unknown as ReadableStream<never>,
    }),
  });
  return { getModel: () => model as unknown as ReturnType<LLMProvider['getModel']> };
}

function failingModel(): LLMProvider {
  return {
    getModel: () => {
      throw new Error('provider unreachable');
    },
  };
}

const shop = { id: 'ds-1', slug: 'shop-slug', name: 'shop', datasource_provider: 'csv-local' } as Datasource;
const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function services(
  overrides: { llm?: LLMProvider; provider?: boolean; attach?: (ds: Datasource) => AttachState } = {},
): HeadlessServices {
  const configStore = {
    read: () => ({ providers: {} }),
    getActiveProvider: () =>
      overrides.provider === false ? null : { id: 'ollama-local', values: { model: 'm' } },
  } as unknown as ConfigStore;
  const attach =
    overrides.attach ??
    ((ds: Datasource): AttachState => ({ status: 'attached', datasource: ds, tables: [] }));
  return {
    compute: {} as HeadlessServices['compute'],
    llm: overrides.llm ?? textModel('There are 10 customers.'),
    logger: quiet,
    agentLimits: { maxSteps: 4, maxRetries: 0, logReportText: false },
    configStore,
    datasourceRepo: {
      findAll: async () => [shop],
      revealSecrets: async (config: Record<string, unknown>) => config,
    } as unknown as HeadlessServices['datasourceRepo'],
    attachedDatasources: {
      attach: async (ds: Datasource) => attach(ds),
      schemas: async () => [],
    } as unknown as HeadlessServices['attachedDatasources'],
  };
}

const noLocal = { listApps: async () => [], listSkills: async () => [], listSubagents: async () => [] };
const args = (overrides: Partial<HeadlessArgs> = {}): HeadlessArgs => ({
  prompt: 'how many customers?',
  datasources: [],
  json: false,
  ...overrides,
});

describe('runHeadless', () => {
  test('prints the final answer and exits 0', async () => {
    const outcome = await runHeadless(services(), noLocal, args({ datasources: ['shop'] }));
    expect(outcome).toEqual({ exitCode: EXIT_OK, stdout: 'There are 10 customers.\n', stderr: '' });
  });

  test('prints the answer and the tools as JSON with --json', async () => {
    const outcome = await runHeadless(services(), noLocal, args({ json: true }));
    expect(JSON.parse(outcome.stdout)).toEqual({ answer: 'There are 10 customers.', tools: [] });
  });

  test('is a user error without a configured provider', async () => {
    const outcome = await runHeadless(services({ provider: false }), noLocal, args({ json: true }));
    expect(outcome.exitCode).toBe(EXIT_USER_ERROR);
    expect(outcome.stderr).toContain('no LLM provider configured');
    expect(JSON.parse(outcome.stdout).error).toContain('no LLM provider configured');
  });

  test('is a user error for an unknown datasource and resolves one by id or slug', async () => {
    const unknown = await runHeadless(services(), noLocal, args({ datasources: ['crm'] }));
    expect(unknown.exitCode).toBe(EXIT_USER_ERROR);
    expect(unknown.stderr).toContain('unknown datasource "crm"');
    for (const reference of ['ds-1', 'shop-slug']) {
      const outcome = await runHeadless(services(), noLocal, args({ datasources: [reference] }));
      expect(outcome.exitCode).toBe(EXIT_OK);
    }
  });

  test('is a runtime error when a datasource does not attach', async () => {
    const outcome = await runHeadless(
      services({ attach: (ds) => ({ status: 'error', datasource: ds, error: 'file not found' }) }),
      noLocal,
      args({ datasources: ['shop'] }),
    );
    expect(outcome.exitCode).toBe(EXIT_RUNTIME_ERROR);
    expect(outcome.stderr).toContain('did not attach: file not found');
  });

  test('is a runtime error when the agent fails', async () => {
    const outcome = await runHeadless(services({ llm: failingModel() }), noLocal, args());
    expect(outcome.exitCode).toBe(EXIT_RUNTIME_ERROR);
    expect(outcome.stderr).toContain('provider unreachable');
  });
});

describe('summarizeToolEvent', () => {
  const base = { id: '1', startedAt: 0, input: {} };

  test('reports the row count of a query', () => {
    const event = {
      ...base,
      name: 'runQuery',
      status: 'done',
      output: { kind: 'runQuery', sql: 'select 1', row: {}, result: { rowCount: 1 } },
    } as unknown as ToolEvent;
    expect(summarizeToolEvent(event)).toEqual({ name: 'runQuery', ok: true, rowCount: 1 });
  });

  test('reports the error of a refused tool call', () => {
    const event = {
      ...base,
      name: 'runQuery',
      status: 'error',
      output: { kind: 'error', message: 'GROUP BY is not allowed' },
    } as unknown as ToolEvent;
    expect(summarizeToolEvent(event)).toEqual({
      name: 'runQuery',
      ok: false,
      error: 'GROUP BY is not allowed',
    });
  });

  test('reports a tool without rows as ok', () => {
    const event = {
      ...base,
      name: 'schema',
      status: 'done',
      output: { kind: 'schema' },
    } as unknown as ToolEvent;
    expect(summarizeToolEvent(event)).toEqual({ name: 'schema', ok: true });
  });
});
