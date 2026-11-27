import { describe, expect, test } from 'bun:test';
import {
  type AgentCompute,
  type AgentResultShape,
  type Compute,
  type DatasourceMetadata,
  type LLMProvider,
  type Logger,
  STRICT_VISIBILITY,
  type TurnContext,
} from '@qwery/domain';
import type { UIMessage, UIMessageChunk } from 'ai';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { createAgentRuntime, finalizationPrompt, TURN_FAILED_MESSAGE } from '../agent-runtime';
import { buildServerSystemPrompt } from '../server-system-prompt';
import { buildServerTools, resultShapeFor, SERVER_TOOL_NAMES, type TurnCatalog } from '../server-tools';

const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const ROW_SECRET = 'alice@example.com';

interface ToolCallScript {
  toolName: string;
  input: Record<string, unknown>;
}

interface RecordingModel {
  model: MockLanguageModelV3;
  prompts: unknown[];
  toolNames: string[][];
}

function chunks(parts: Array<Record<string, unknown>>): ReadableStream<never> {
  return simulateReadableStream({
    chunks: parts,
    initialDelayInMs: 0,
    chunkDelayInMs: 1,
  }) as unknown as ReadableStream<never>;
}

const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

function recordingModel(calls: ToolCallScript[], finalText = 'done'): RecordingModel {
  const prompts: unknown[] = [];
  const toolNames: string[][] = [];
  let step = 0;
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      prompts.push(options.prompt);
      toolNames.push((options.tools ?? []).map((t) => t.name));
      const call = calls[step];
      step += 1;
      if (call) {
        return {
          stream: chunks([
            { type: 'stream-start', warnings: [] },
            {
              type: 'tool-call',
              toolCallId: `call-${step}`,
              toolName: call.toolName,
              input: JSON.stringify(call.input),
            },
            { type: 'finish', finishReason: 'tool-calls', usage },
          ]),
        };
      }
      return {
        stream: chunks([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: finalText },
          { type: 'text-end', id: 't' },
          { type: 'finish', finishReason: 'stop', usage },
        ]),
      };
    },
  });
  return { model, prompts, toolNames };
}

function llmOf(model: MockLanguageModelV3): LLMProvider {
  return { getModel: () => model as unknown as ReturnType<LLMProvider['getModel']> };
}

interface RecordedCall {
  method: 'runSql' | 'describeSql' | 'present';
  datasourceIds: string[];
  sql: string;
  shape?: AgentResultShape;
}

function stubAgentCompute(label: string): { compute: AgentCompute; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const compute: AgentCompute = {
    runSql: async (ctx, sql, shape) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      calls.push({ method: 'runSql', datasourceIds: [...ctx.datasourceIds], sql, shape });
      return { shape: 'aggregate', row: { total: label } };
    },
    describeSql: async (ctx, sql) => {
      calls.push({ method: 'describeSql', datasourceIds: [...ctx.datasourceIds], sql });
      return { columns: [{ name: 'email', type: 'VARCHAR' }] };
    },
    present: async (ctx, sql) => {
      calls.push({ method: 'present', datasourceIds: [...ctx.datasourceIds], sql });
      return {
        kind: 'local',
        rowCount: 2,
        columns: [{ name: 'email', type: 'VARCHAR' }],
        rows: [{ email: ROW_SECRET }, { email: 'bob@example.com' }],
      };
    },
  };
  return { compute, calls };
}

function turnContext(overrides: Partial<TurnContext> = {}): TurnContext {
  return {
    conversationId: 'conv-1',
    datasourceIds: ['ds-1'],
    visibility: STRICT_VISIBILITY,
    classifications: [],
    ...overrides,
  };
}

function catalogWith(columns: Array<{ table: string; name: string; data_type?: string }>): TurnCatalog {
  const metadata = {
    columns: columns.map((column) => ({ data_type: 'VARCHAR', ...column })),
  } as unknown as DatasourceMetadata;
  return {
    schemaProvider: {
      listSchemas: async () => [{ datasourceId: 'ds-1', datasourceName: 'main', metadata }],
    },
  };
}

function userMessage(text: string): UIMessage {
  return { id: `u-${text}`, role: 'user', parts: [{ type: 'text', text }] };
}

async function collect(stream: ReadableStream<UIMessageChunk>): Promise<UIMessageChunk[]> {
  const parts: UIMessageChunk[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return parts;
    parts.push(value);
  }
}

function toolOutputs(parts: UIMessageChunk[]): unknown[] {
  return parts.flatMap((part) => (part.type === 'tool-output-available' ? [part.output] : []));
}

describe('createAgentRuntime — server profile', () => {
  test('streams AI SDK UI message parts ending with the model text', async () => {
    const { model } = recordingModel([]);
    const { compute } = stubAgentCompute('a');
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(model),
      logger: silentLogger,
    });
    const parts = await collect(runtime.runTurn(turnContext(), [userMessage('hi')]));
    const types = parts.map((part) => part.type);
    expect(types[0]).toBe('start');
    expect(types.at(-1)).toBe('finish');
    expect(parts.some((part) => part.type === 'text-delta' && part.delta === 'done')).toBe(true);
  });

  test('advertises only the server tools to the model, never host tools', async () => {
    const recording = recordingModel([]);
    const { compute } = stubAgentCompute('a');
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(recording.model),
      logger: silentLogger,
    });
    await collect(runtime.runTurn(turnContext(), [userMessage('hi')]));
    const advertised = recording.toolNames[0] ?? [];
    expect([...advertised].sort()).toEqual([...SERVER_TOOL_NAMES].sort());
    for (const hostTool of ['bash', 'read', 'write', 'edit']) expect(advertised).not.toContain(hostTool);
  });

  test('the server tool set has exactly the server tool names', () => {
    const { compute } = stubAgentCompute('a');
    const tools = buildServerTools({
      ctx: turnContext(),
      agentCompute: compute,
      catalog: {},
      logger: silentLogger,
    });
    expect(Object.keys(tools).sort()).toEqual([...SERVER_TOOL_NAMES].sort());
  });

  test('present gives the UI the result reference and the model only the row count', async () => {
    const recording = recordingModel([
      { toolName: 'describeQuery', input: { sql: 'SELECT email FROM users' } },
      { toolName: 'present', input: { sql: 'SELECT email FROM users', template: '{{table}}' } },
    ]);
    const { compute } = stubAgentCompute('a');
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(recording.model),
      logger: silentLogger,
    });
    const parts = await collect(runtime.runTurn(turnContext(), [userMessage('list users')]));

    expect(toolOutputs(parts)).toContainEqual(
      expect.objectContaining({ kind: 'local', rowCount: 2, template: '{{table}}' }),
    );
    expect(recording.prompts).toHaveLength(3);
    const modelSaw = JSON.stringify(recording.prompts);
    expect(modelSaw).not.toContain(ROW_SECRET);
    expect(modelSaw).toContain('"rowCount":2');
  });

  test('rows from an earlier present in the history never reach the model', async () => {
    const recording = recordingModel([]);
    const { compute } = stubAgentCompute('a');
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(recording.model),
      logger: silentLogger,
    });
    const history: UIMessage[] = [
      userMessage('list users'),
      {
        id: 'a-1',
        role: 'assistant',
        parts: [
          {
            type: 'tool-present',
            toolCallId: 'call-old',
            state: 'output-available',
            input: { sql: 'SELECT email FROM users' },
            output: {
              kind: 'local',
              rowCount: 1,
              columns: [{ name: 'email', type: 'VARCHAR' }],
              rows: [{ email: ROW_SECRET }],
            },
          },
        ],
      },
      userMessage('how many?'),
    ];
    await collect(runtime.runTurn(turnContext(), history));
    expect(JSON.stringify(recording.prompts)).not.toContain(ROW_SECRET);
  });

  test('level A refuses a non-aggregate runQuery before it reaches compute', async () => {
    const recording = recordingModel([{ toolName: 'runQuery', input: { sql: 'SELECT email FROM users' } }]);
    const { compute, calls } = stubAgentCompute('a');
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(recording.model),
      logger: silentLogger,
    });
    const parts = await collect(runtime.runTurn(turnContext(), [userMessage('emails')]));
    expect(calls).toHaveLength(0);
    expect(toolOutputs(parts)[0]).toMatchObject({ ok: false });
  });

  test('two concurrent runtimes never cross their datasources', async () => {
    const first = stubAgentCompute('tenant-a-total');
    const second = stubAgentCompute('tenant-b-total');
    const script = (sql: string): ToolCallScript[] => [
      { toolName: 'runQuery', input: { sql } },
      { toolName: 'present', input: { sql: 'SELECT * FROM t' } },
      { toolName: 'runQuery', input: { sql } },
    ];
    const firstModel = recordingModel(script('SELECT COUNT(*) FROM a'));
    const secondModel = recordingModel(script('SELECT SUM(x) FROM b'));
    const firstRuntime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: first.compute,
      llm: llmOf(firstModel.model),
      logger: silentLogger,
    });
    const secondRuntime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: second.compute,
      llm: llmOf(secondModel.model),
      logger: silentLogger,
    });

    await Promise.all([
      collect(
        firstRuntime.runTurn(turnContext({ conversationId: 'c-a', datasourceIds: ['ds-a'] }), [
          userMessage('a'),
        ]),
      ),
      collect(
        secondRuntime.runTurn(turnContext({ conversationId: 'c-b', datasourceIds: ['ds-b'] }), [
          userMessage('b'),
        ]),
      ),
    ]);

    expect(first.calls).toHaveLength(3);
    expect(second.calls).toHaveLength(3);
    expect(first.calls.every((call) => call.datasourceIds.join() === 'ds-a')).toBe(true);
    expect(second.calls.every((call) => call.datasourceIds.join() === 'ds-b')).toBe(true);
    expect(JSON.stringify(firstModel.prompts)).toContain('tenant-a-total');
    expect(JSON.stringify(firstModel.prompts)).not.toContain('tenant-b-total');
    expect(JSON.stringify(secondModel.prompts)).not.toContain('tenant-a-total');
  });

  test('a failing model yields a generic error part, not internal details', async () => {
    const model = new MockLanguageModelV3({
      doStream: async () => {
        throw new Error('upstream secret detail');
      },
    });
    const { compute } = stubAgentCompute('a');
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(model),
      logger: silentLogger,
      maxRetries: 0,
    });
    const parts = await collect(runtime.runTurn(turnContext(), [userMessage('hi')]));
    const errors = parts.filter((part) => part.type === 'error');
    expect(errors.length).toBeGreaterThan(0);
    for (const part of errors) expect(part).toMatchObject({ errorText: TURN_FAILED_MESSAGE });
  });

  test('hitting maxSteps mid tool calling runs a tool-less pass that writes the final answer', async () => {
    const recording = recordingModel(
      [
        { toolName: 'describeQuery', input: { sql: 'SELECT 1' } },
        { toolName: 'describeQuery', input: { sql: 'SELECT 2' } },
      ],
      'final answer',
    );
    const { compute } = stubAgentCompute('a');
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(recording.model),
      logger: silentLogger,
      maxSteps: 2,
    });
    const parts = await collect(runtime.runTurn(turnContext(), [userMessage('hi')]));

    expect(recording.prompts).toHaveLength(3);
    expect(recording.toolNames[2]).toEqual([]);
    expect(JSON.stringify(recording.prompts[2])).toContain(finalizationPrompt(2));
    expect(parts.some((part) => part.type === 'text-delta' && part.delta === 'final answer')).toBe(true);
    expect(parts.filter((part) => part.type === 'start')).toHaveLength(1);
    expect(parts.filter((part) => part.type === 'finish')).toHaveLength(1);
    expect(parts.at(-1)?.type).toBe('finish');
  });

  test('a step-limit finalization keeps one start chunk carrying the host message id', async () => {
    const recording = recordingModel(
      [
        { toolName: 'describeQuery', input: { sql: 'SELECT 1' } },
        { toolName: 'describeQuery', input: { sql: 'SELECT 2' } },
      ],
      'final answer',
    );
    const { compute } = stubAgentCompute('a');
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(recording.model),
      logger: silentLogger,
      maxSteps: 2,
    });
    const parts = await collect(
      runtime.runTurn(turnContext({ messageId: 'msg-host-1' }), [userMessage('hi')]),
    );
    expect(parts.filter((part) => part.type === 'start')).toEqual([
      { type: 'start', messageId: 'msg-host-1' },
    ]);
  });

  test('no finalization pass when the turn ends before maxSteps', async () => {
    const recording = recordingModel([{ toolName: 'describeQuery', input: { sql: 'SELECT 1' } }]);
    const { compute } = stubAgentCompute('a');
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(recording.model),
      logger: silentLogger,
      maxSteps: 5,
    });
    const parts = await collect(runtime.runTurn(turnContext(), [userMessage('hi')]));
    expect(recording.prompts).toHaveLength(2);
    expect(JSON.stringify(recording.prompts)).not.toContain('tool-call limit');
    expect(parts.filter((part) => part.type === 'finish')).toHaveLength(1);
  });

  test('compacts an oversized history before calling the model', async () => {
    const prompts: unknown[] = [];
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'rolling summary' }],
        finishReason: 'stop',
        usage,
        warnings: [],
      }),
      doStream: async (options) => {
        prompts.push(options.prompt);
        return {
          stream: chunks([
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'after compaction' },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: 'stop', usage },
          ]),
        };
      },
    });
    const { compute } = stubAgentCompute('a');
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(model),
      logger: silentLogger,
      contextLimit: 5_000,
    });
    const longBlob = 'x'.repeat(20_000);
    const history: UIMessage[] = [
      userMessage(longBlob),
      { id: 'a-1', role: 'assistant', parts: [{ type: 'text', text: longBlob }] },
      userMessage('and now?'),
    ];
    const parts = await collect(runtime.runTurn(turnContext(), history));

    expect(parts.some((part) => part.type === 'data-compaction')).toBe(true);
    expect(parts.some((part) => part.type === 'text-delta' && part.delta === 'after compaction')).toBe(true);
    expect(JSON.stringify(prompts[0]).length).toBeLessThan(2 * longBlob.length);
  });

  test('the default server prompt names only server tools and the visibility rules', async () => {
    const recording = recordingModel([]);
    const { compute } = stubAgentCompute('a');
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(recording.model),
      logger: silentLogger,
    });
    const ctx = turnContext({ visibility: { level: 'B', maxGroups: 30 } });
    await collect(runtime.runTurn(ctx, [userMessage('hi')]));
    const system = JSON.stringify((recording.prompts[0] as Array<{ role: string }>)[0]);
    expect(system).toContain(JSON.stringify(buildServerSystemPrompt(ctx)).slice(1, -1));
    expect(system).toContain('at most 30 groups');
  });
});

describe('buildServerSystemPrompt', () => {
  const HOST_TOOL_WORDS = /\b(bash|read|write|edit|shell|file|files|filesystem|directory|cwd)\b/i;

  test('mentions no host tool at either visibility level', () => {
    for (const visibility of [STRICT_VISIBILITY, { level: 'B' as const, maxGroups: 20 }]) {
      const prompt = buildServerSystemPrompt({ visibility });
      expect(prompt).not.toMatch(HOST_TOOL_WORDS);
      for (const name of SERVER_TOOL_NAMES) expect(prompt).toContain(name);
    }
  });

  test('level A forbids GROUP BY in runQuery and level B states the group cap', () => {
    expect(buildServerSystemPrompt({ visibility: STRICT_VISIBILITY })).toContain('no GROUP BY');
    expect(buildServerSystemPrompt({ visibility: { level: 'B', maxGroups: 42 } })).toContain(
      'at most 42 groups',
    );
  });
});

describe('runTurn names the answer it streams', () => {
  function serverRuntime(answer: string) {
    const recording = recordingModel([], answer);
    return createAgentRuntime({
      toolProfile: 'server',
      agentCompute: stubAgentCompute('a').compute,
      llm: llmOf(recording.model),
      logger: silentLogger,
    });
  }

  test('the first chunk starts the host message id', async () => {
    const parts = await collect(
      serverRuntime('hello').runTurn(turnContext({ messageId: 'msg-42' }), [userMessage('hi')]),
    );
    expect(parts[0]).toEqual({ type: 'start', messageId: 'msg-42' });
  });

  test('without a host id the start chunk still carries a generated id', async () => {
    const parts = await collect(serverRuntime('hello').runTurn(turnContext(), [userMessage('hi')]));
    const start = parts.find((part) => part.type === 'start') as { messageId?: string } | undefined;
    expect(typeof start?.messageId).toBe('string');
    expect(start?.messageId?.length).toBeGreaterThan(0);
  });

  test('each turn without a host id gets its own id', async () => {
    const runtime = serverRuntime('hello');
    const idOf = async () =>
      (
        (await collect(runtime.runTurn(turnContext(), [userMessage('hi')]))).find(
          (part) => part.type === 'start',
        ) as {
          messageId?: string;
        }
      )?.messageId;
    expect(await idOf()).not.toBe(await idOf());
  });
});

describe('resultShapeFor', () => {
  test('level A asks for a single aggregate row', () => {
    expect(resultShapeFor(turnContext())).toEqual({ shape: 'aggregate' });
  });

  test('level B asks for bounded groups and names the sensitive columns of attached datasources', () => {
    const shape = resultShapeFor(
      turnContext({
        visibility: { level: 'B', maxGroups: 500 },
        classifications: [
          { datasourceId: 'ds-1', table: 'users', column: 'email', sensitive: true, reason: 'masking' },
          { datasourceId: 'ds-1', table: 'users', column: 'email', sensitive: true, reason: 'user' },
          { datasourceId: 'ds-1', table: 'users', column: 'country', sensitive: false, reason: 'user' },
          { datasourceId: 'ds-other', table: 'cards', column: 'pan', sensitive: true, reason: 'detector' },
        ],
      }),
    );
    expect(shape).toEqual({
      shape: 'groups',
      maxGroups: 100,
      minGroupSize: 5,
      sensitiveColumns: ['users.email'],
    });
  });

  test('level B runQuery returns groups to the model', async () => {
    const recording = recordingModel([
      { toolName: 'runQuery', input: { sql: 'SELECT country, COUNT(*) AS n FROM users GROUP BY country' } },
    ]);
    const shapes: AgentResultShape[] = [];
    const compute: AgentCompute = {
      runSql: async (_ctx, _sql, shape) => {
        shapes.push(shape);
        return { shape: 'groups', groups: [{ country: 'FR', n: 7 }] };
      },
      describeSql: async () => ({ columns: [] }),
      present: async () => ({ kind: 'execution', executionId: 'e', rowCount: 0, columns: [] }),
    };
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(recording.model),
      logger: silentLogger,
      catalogFor: () => catalogWith([{ table: 'users', name: 'country' }]),
    });
    await collect(
      runtime.runTurn(turnContext({ visibility: { level: 'B', maxGroups: 20 } }), [
        userMessage('by country'),
      ]),
    );
    expect(shapes).toEqual([{ shape: 'groups', maxGroups: 20, minGroupSize: 5, sensitiveColumns: [] }]);
    expect(JSON.stringify(recording.prompts)).toContain('"country":"FR"');
  });

  test('level A refuses a groups answer from compute', async () => {
    const recording = recordingModel([
      { toolName: 'runQuery', input: { sql: 'SELECT COUNT(*) FROM users' } },
    ]);
    const compute: AgentCompute = {
      runSql: async () => ({ shape: 'groups', groups: [{ email: ROW_SECRET }] }),
      describeSql: async () => ({ columns: [] }),
      present: async () => ({ kind: 'execution', executionId: 'e', rowCount: 0, columns: [] }),
    };
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(recording.model),
      logger: silentLogger,
    });
    await collect(runtime.runTurn(turnContext(), [userMessage('count')]));
    expect(JSON.stringify(recording.prompts)).not.toContain(ROW_SECRET);
  });
});

describe('server runQuery enforces the visibility level', () => {
  const sensitiveEmail = turnContext({
    visibility: { level: 'B', maxGroups: 2 },
    classifications: [
      { datasourceId: 'ds-1', table: 'Users', column: 'EMAIL', sensitive: true, reason: 'masking' },
    ],
  });

  function serverRuntimeOver(sql: string, compute: AgentCompute, catalog?: TurnCatalog) {
    const recording = recordingModel([{ toolName: 'runQuery', input: { sql } }]);
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(recording.model),
      logger: silentLogger,
      catalogFor: () => catalog ?? catalogWith([{ table: 'users', name: 'country' }]),
    });
    return { recording, runtime };
  }

  test('a group key on a sensitive column never reaches compute', async () => {
    let computeCalls = 0;
    const { recording, runtime } = serverRuntimeOver(
      'SELECT u.email, COUNT(*) FROM users u GROUP BY u.email',
      {
        runSql: async () => {
          computeCalls++;
          return { shape: 'groups', groups: [{ email: ROW_SECRET }] };
        },
        describeSql: async () => ({ columns: [] }),
        present: async () => ({ kind: 'execution', executionId: 'e', rowCount: 0, columns: [] }),
      },
    );
    await collect(runtime.runTurn(sensitiveEmail, [userMessage('by email')]));
    expect(computeCalls).toBe(0);
    expect(JSON.stringify(recording.prompts)).toContain('sensitive');
    expect(JSON.stringify(recording.prompts)).not.toContain(ROW_SECRET);
  });

  test('more groups than maxGroups from compute are refused', async () => {
    const { recording, runtime } = serverRuntimeOver(
      'SELECT country, COUNT(*) AS n FROM users GROUP BY country',
      {
        runSql: async () => ({
          shape: 'groups',
          groups: [
            { country: 'FR', n: 9 },
            { country: 'DE', n: 9 },
            { country: ROW_SECRET, n: 9 },
          ],
        }),
        describeSql: async () => ({ columns: [] }),
        present: async () => ({ kind: 'execution', executionId: 'e', rowCount: 0, columns: [] }),
      },
    );
    await collect(runtime.runTurn(sensitiveEmail, [userMessage('by country')]));
    expect(JSON.stringify(recording.prompts)).not.toContain(ROW_SECRET);
  });

  test('a compute error loses its quoted literals before reaching the model', async () => {
    const { recording, runtime } = serverRuntimeOver('SELECT COUNT(*) FROM users', {
      runSql: async () => {
        throw new Error(`Could not convert string '${ROW_SECRET}' to INT32`);
      },
      describeSql: async () => ({ columns: [] }),
      present: async () => ({ kind: 'execution', executionId: 'e', rowCount: 0, columns: [] }),
    });
    await collect(runtime.runTurn(turnContext(), [userMessage('count')]));
    expect(JSON.stringify(recording.prompts)).toContain('[type-error]');
    expect(JSON.stringify(recording.prompts)).not.toContain(ROW_SECRET);
  });
});

describe('server runQuery enforces the minimum group size', () => {
  const grouped = turnContext({ visibility: { level: 'B', maxGroups: 20, minGroupSize: 5 } });

  function runtimeAnswering(groups: Record<string, unknown>[]) {
    const recording = recordingModel([
      { toolName: 'runQuery', input: { sql: 'SELECT country, COUNT(*) AS n FROM users GROUP BY country' } },
    ]);
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: {
        runSql: async () => ({ shape: 'groups', groups }),
        describeSql: async () => ({ columns: [] }),
        present: async () => ({ kind: 'execution', executionId: 'e', rowCount: 0, columns: [] }),
      },
      llm: llmOf(recording.model),
      logger: silentLogger,
      catalogFor: () => catalogWith([{ table: 'users', name: 'country' }]),
    });
    return { recording, runtime };
  }

  test('a group of fewer than k rows refuses the whole answer', async () => {
    const { recording, runtime } = runtimeAnswering([
      { country: 'FR', n: 12 },
      { country: 'LU', n: 1 },
    ]);
    await collect(runtime.runTurn(grouped, [userMessage('by country')]));
    expect(JSON.stringify(recording.prompts)).toContain('[small-group]');
    expect(JSON.stringify(recording.prompts)).not.toContain('"country":"LU"');
    expect(JSON.stringify(recording.prompts)).not.toContain('"country":"FR"');
  });

  test('groups of at least k rows reach the model', async () => {
    const { recording, runtime } = runtimeAnswering([{ country: 'FR', n: 5 }]);
    await collect(runtime.runTurn(grouped, [userMessage('by country')]));
    expect(JSON.stringify(recording.prompts)).toContain('"country":"FR"');
  });
});

describe('server runQuery never relays engine free text', () => {
  test('a Postgres error quoting a value in double quotes reaches the model as a code', async () => {
    const recording = recordingModel([
      { toolName: 'runQuery', input: { sql: 'SELECT COUNT(*) FROM users' } },
    ]);
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: {
        runSql: async () => {
          throw new Error(`invalid input syntax for type integer: "${ROW_SECRET}"`);
        },
        describeSql: async () => {
          throw new Error(`invalid input syntax for type integer: "${ROW_SECRET}"`);
        },
        present: async () => ({ kind: 'execution', executionId: 'e', rowCount: 0, columns: [] }),
      },
      llm: llmOf(recording.model),
      logger: silentLogger,
    });
    await collect(runtime.runTurn(turnContext(), [userMessage('count')]));
    expect(JSON.stringify(recording.prompts)).toContain('[type-error]');
    expect(JSON.stringify(recording.prompts)).not.toContain(ROW_SECRET);
  });
});

describe('server runQuery detects personal data without classifications', () => {
  const grouped = turnContext({ visibility: { level: 'B', maxGroups: 20 }, classifications: [] });
  const usersCatalog = catalogWith([
    { table: 'users', name: 'email' },
    { table: 'users', name: 'region' },
  ]);

  function groupsCompute(groups: Record<string, unknown>[]) {
    const shapes: AgentResultShape[] = [];
    const compute: AgentCompute = {
      runSql: async (_ctx, _sql, shape) => {
        shapes.push(shape);
        return { shape: 'groups', groups };
      },
      describeSql: async () => ({ columns: [] }),
      present: async () => ({ kind: 'execution', executionId: 'e', rowCount: 0, columns: [] }),
    };
    return { compute, shapes };
  }

  function runtimeFor(sql: string, compute: AgentCompute, catalog: TurnCatalog | undefined) {
    const recording = recordingModel([{ toolName: 'runQuery', input: { sql } }]);
    const runtime = createAgentRuntime({
      toolProfile: 'server',
      agentCompute: compute,
      llm: llmOf(recording.model),
      logger: silentLogger,
      catalogFor: () => catalog ?? {},
    });
    return { recording, runtime };
  }

  test('a group key on a detected email column is refused before compute', async () => {
    const { compute, shapes } = groupsCompute([{ email: ROW_SECRET, n: 1 }]);
    const sql = 'SELECT email, COUNT(*) AS n FROM users GROUP BY email';
    const { recording, runtime } = runtimeFor(sql, compute, usersCatalog);
    await collect(runtime.runTurn(grouped, [userMessage('by email')]));
    expect(shapes).toEqual([]);
    expect(JSON.stringify(recording.prompts)).toContain('is sensitive and cannot be a group key');
    expect(JSON.stringify(recording.prompts)).not.toContain(ROW_SECRET);
  });

  test('a non-personal group key still answers groups and names the detected column', async () => {
    const { compute, shapes } = groupsCompute([{ region: 'eu', n: 6 }]);
    const sql = 'SELECT region, COUNT(*) AS n FROM users GROUP BY region';
    const { recording, runtime } = runtimeFor(sql, compute, usersCatalog);
    await collect(runtime.runTurn(grouped, [userMessage('by region')]));
    expect(shapes).toEqual([
      { shape: 'groups', maxGroups: 20, minGroupSize: 5, sensitiveColumns: ['users.email'] },
    ]);
    expect(JSON.stringify(recording.prompts)).toContain('"region":"eu"');
  });

  test('a user tag cannot clear a detected column on the server', () => {
    const shape = resultShapeFor(
      turnContext({
        visibility: { level: 'B', maxGroups: 20 },
        classifications: [
          { datasourceId: 'ds-1', table: 'users', column: 'email', sensitive: false, reason: 'user' },
        ],
      }),
      [{ datasourceId: 'ds-1', table: 'users', column: 'email', type: 'VARCHAR' }],
    );
    expect(shape).toEqual({
      shape: 'groups',
      maxGroups: 20,
      minGroupSize: 5,
      sensitiveColumns: ['users.email'],
    });
  });

  test.each<[string, TurnCatalog | undefined]>([
    ['no catalog', undefined],
    [
      'a catalog error for the attached datasource',
      {
        schemaProvider: {
          listSchemas: async () => [{ datasourceId: 'ds-1', datasourceName: 'm', error: 'down' }],
        },
      },
    ],
    [
      'a catalog that throws',
      { schemaProvider: { listSchemas: async () => Promise.reject(new Error('x')) } },
    ],
    ['a catalog missing the attached datasource', { schemaProvider: { listSchemas: async () => [] } }],
  ])('level B falls back to level A with %s', async (_label, catalog) => {
    const { compute, shapes } = groupsCompute([{ region: 'eu', n: 6 }]);
    const sql = 'SELECT region, COUNT(*) AS n FROM users GROUP BY region';
    const { recording, runtime } = runtimeFor(sql, compute, catalog);
    await collect(runtime.runTurn(grouped, [userMessage('by region')]));
    expect(shapes).toEqual([]);
    expect(JSON.stringify(recording.prompts)).not.toContain('"region":"eu"');
  });
});

describe('createAgentRuntime — cli profile', () => {
  const localCompute: Compute = {
    runSql: async () => ({ columns: ['n'], rows: [{ n: 1 }], rowCount: 1, durationMs: 0 }),
    describeSql: async () => ({ columns: [] }),
  };

  test('runAgent keeps the callback contract the TUI uses', async () => {
    const { model } = recordingModel([], 'cli answer');
    const runtime = createAgentRuntime({
      toolProfile: 'cli',
      compute: localCompute,
      llm: llmOf(model),
      logger: silentLogger,
    });
    const tokens: string[] = [];
    const result = await runtime.runAgent({
      messages: [{ role: 'user', content: 'hi' }],
      onToolEvent: () => undefined,
      onToken: (delta) => tokens.push(delta),
      disableCompaction: true,
    });
    expect(result.text).toBe('cli answer');
    expect(tokens.join('')).toBe('cli answer');
  });

  test('runTurn keeps the host tools of the cli profile', async () => {
    const recording = recordingModel([]);
    const runtime = createAgentRuntime({
      toolProfile: 'cli',
      compute: localCompute,
      llm: llmOf(recording.model),
      logger: silentLogger,
    });
    await collect(runtime.runTurn(turnContext(), [userMessage('hi')]));
    expect(recording.toolNames[0]).toContain('bash');
  });
});
