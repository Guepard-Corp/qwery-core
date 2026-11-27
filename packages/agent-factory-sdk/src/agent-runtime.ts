import type { AgentCompute, Compute, LLMProvider, Logger, TurnContext } from '@qwery/domain';
import {
  convertToModelMessages,
  createUIMessageStream,
  type LanguageModel,
  stepCountIs,
  streamText,
  type ToolSet,
  type UIMessage,
  type UIMessageChunk,
} from 'ai';
import { DEFAULT_MAX_RETRIES, DEFAULT_MAX_STEPS, runAgent, withAgentReasoningEffort } from './agent-loop';
import { type AgentSpec, DataAgentSpec } from './agent-spec';
import type { AgentRunOptions, AgentRunResult } from './agent-types';
import { createFileLocks } from './edit-tool';
import { buildServerTools, type TurnCatalog } from './server-tools';
import { buildSystemPrompt } from './system-prompt';
import { buildTools } from './tools';

export const TURN_FAILED_MESSAGE = 'The agent turn failed.';

interface AgentRuntimeBaseOptions {
  llm: LLMProvider;
  logger: Logger;
  maxSteps?: number;
  maxRetries?: number;
  agent?: AgentSpec;
}

export interface ServerAgentRuntimeOptions extends AgentRuntimeBaseOptions {
  toolProfile: 'server';
  agentCompute: AgentCompute;
  catalogFor?: (ctx: TurnContext) => TurnCatalog;
  systemPromptFor?: (ctx: TurnContext) => string;
}

export interface CliAgentRuntimeOptions extends AgentRuntimeBaseOptions {
  toolProfile: 'cli';
  compute: Compute;
  logReportText?: boolean;
}

export type AgentRuntimeOptions = ServerAgentRuntimeOptions | CliAgentRuntimeOptions;

export interface AgentRuntime {
  runTurn(ctx: TurnContext, messages: UIMessage[]): ReadableStream<UIMessageChunk>;
}

export type CliTurnOptions = Omit<
  AgentRunOptions,
  'compute' | 'llm' | 'logger' | 'maxSteps' | 'maxRetries' | 'logReportText' | 'fileLocks'
>;

export interface CliAgentRuntime extends AgentRuntime {
  runAgent(opts: CliTurnOptions): Promise<AgentRunResult>;
}

interface TurnStreamInput {
  ctx: TurnContext;
  messages: UIMessage[];
  tools: ToolSet;
  system: string;
  llm: LLMProvider;
  agent: AgentSpec;
  logger: Logger;
  maxSteps: number;
  maxRetries: number;
}

function streamTurn(input: TurnStreamInput): ReadableStream<UIMessageChunk> {
  const { ctx, logger } = input;
  const providerOptions = withAgentReasoningEffort(
    input.llm.getProviderOptions?.(),
    input.agent.reasoningEffort,
  );
  return createUIMessageStream({
    execute: async ({ writer }) => {
      logger.info('agent.turn.start', {
        conversationId: ctx.conversationId,
        messageCount: input.messages.length,
      });
      const messages = await convertToModelMessages(input.messages, {
        tools: input.tools,
        ignoreIncompleteToolCalls: true,
      });
      const result = streamText({
        model: input.llm.getModel() as LanguageModel,
        ...(providerOptions
          ? { providerOptions: providerOptions as Parameters<typeof streamText>[0]['providerOptions'] }
          : {}),
        system: input.system,
        messages,
        tools: input.tools,
        stopWhen: stepCountIs(input.maxSteps),
        maxRetries: input.maxRetries,
        abortSignal: ctx.signal,
      });
      writer.merge(result.toUIMessageStream({ onError: () => TURN_FAILED_MESSAGE }));
    },
    onError: (error) => {
      logger.error('agent.turn.error', {
        conversationId: ctx.conversationId,
        message: error instanceof Error ? error.message : String(error),
      });
      return TURN_FAILED_MESSAGE;
    },
  });
}

function defaultSystemPrompt(agent: AgentSpec): string {
  return buildSystemPrompt({ agentPreamble: agent.promptPreamble, agentSystemPrompt: agent.systemPrompt });
}

function createServerRuntime(options: ServerAgentRuntimeOptions): AgentRuntime {
  const agent = options.agent ?? DataAgentSpec;
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  return {
    runTurn(ctx, messages) {
      const tools = buildServerTools({
        ctx,
        agentCompute: options.agentCompute,
        catalog: options.catalogFor?.(ctx) ?? {},
        logger: options.logger,
      });
      const system = options.systemPromptFor?.(ctx) ?? defaultSystemPrompt(agent);
      const { llm, logger } = options;
      return streamTurn({ ctx, messages, tools, system, llm, agent, logger, maxSteps, maxRetries });
    },
  };
}

function createCliRuntime(options: CliAgentRuntimeOptions): CliAgentRuntime {
  const agent = options.agent ?? DataAgentSpec;
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const fileLocks = createFileLocks();
  const { compute, llm, logger } = options;
  return {
    runTurn(ctx, messages) {
      const allTools = buildTools({
        compute,
        logger,
        fileLocks,
        signal: ctx.signal,
        onEvent: () => undefined,
      });
      const tools = Object.fromEntries(
        Object.entries(allTools).filter(([name]) => agent.tools.includes(name as keyof typeof allTools)),
      ) as ToolSet;
      const system = defaultSystemPrompt(agent);
      return streamTurn({ ctx, messages, tools, system, llm, agent, logger, maxSteps, maxRetries });
    },
    runAgent(opts) {
      return runAgent({
        ...opts,
        compute,
        llm,
        logger,
        maxSteps,
        maxRetries,
        logReportText: options.logReportText ?? false,
        fileLocks,
      });
    },
  };
}

export function createAgentRuntime(options: ServerAgentRuntimeOptions): AgentRuntime;
export function createAgentRuntime(options: CliAgentRuntimeOptions): CliAgentRuntime;
export function createAgentRuntime(options: AgentRuntimeOptions): AgentRuntime | CliAgentRuntime {
  return options.toolProfile === 'server' ? createServerRuntime(options) : createCliRuntime(options);
}
