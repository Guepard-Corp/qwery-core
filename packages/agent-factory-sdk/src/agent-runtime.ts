import type { AgentCompute, Compute, LLMProvider, Logger, TurnContext } from '@qwery/domain';
import {
  convertToModelMessages,
  createUIMessageStream,
  generateId,
  type LanguageModel,
  type ModelMessage,
  stepCountIs,
  streamText,
  type ToolSet,
  type UIMessage,
  type UIMessageChunk,
  type UIMessageStreamWriter,
} from 'ai';
import { DEFAULT_MAX_RETRIES, DEFAULT_MAX_STEPS, runAgent, withAgentReasoningEffort } from './agent-loop';
import { type AgentSpec, DataAgentSpec } from './agent-spec';
import type { AgentRunOptions, AgentRunResult } from './agent-types';
import { estimateTotalTokens, makeAiSdkSummaryGenerator, runCompaction } from './compaction';
import { createFileLocks } from './edit-tool';
import { buildServerSystemPrompt } from './server-system-prompt';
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
  contextLimit?: number;
  compactionReserved?: number;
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
  contextLimit?: number;
  compactionReserved?: number;
}

type TurnWriter = UIMessageStreamWriter<UIMessage>;

async function compactTurnMessages(
  input: TurnStreamInput,
  messages: ModelMessage[],
  writer: TurnWriter,
): Promise<ModelMessage[]> {
  if (!input.contextLimit || input.contextLimit <= 0) return messages;
  const promptTokens = estimateTotalTokens(messages);
  const compaction = await runCompaction({
    messages,
    promptTokens,
    contextLimit: input.contextLimit,
    reserved: input.compactionReserved,
    summaryGenerator: makeAiSdkSummaryGenerator(input.llm.getModel() as LanguageModel),
  });
  if (compaction.phase === 'none') return messages;
  input.logger.info('agent.compaction', {
    conversationId: input.ctx.conversationId,
    phase: compaction.phase,
    savedTokens: compaction.savedTokens,
    promptTokensBefore: promptTokens,
  });
  writer.write({
    type: 'data-compaction',
    transient: true,
    data: { phase: compaction.phase, summary: compaction.summary, savedTokens: compaction.savedTokens },
  });
  return compaction.messages;
}

export function finalizationPrompt(maxSteps: number): string {
  return `You reached the ${maxSteps}-step tool-call limit. Do not call any more tools. Summarize the findings you have gathered and give your final answer now.`;
}

function streamTurn(input: TurnStreamInput): ReadableStream<UIMessageChunk> {
  const { ctx, logger } = input;
  const providerOptions = withAgentReasoningEffort(
    input.llm.getProviderOptions?.(),
    input.agent.reasoningEffort,
  );
  const providerOptionsArg = providerOptions
    ? { providerOptions: providerOptions as Parameters<typeof streamText>[0]['providerOptions'] }
    : {};
  const onError = () => TURN_FAILED_MESSAGE;
  return createUIMessageStream({
    execute: async ({ writer }) => {
      logger.info('agent.turn.start', {
        conversationId: ctx.conversationId,
        messageCount: input.messages.length,
      });
      const converted = await convertToModelMessages(input.messages, {
        tools: input.tools,
        ignoreIncompleteToolCalls: true,
      });
      const messages = await compactTurnMessages(input, converted, writer);
      const result = streamText({
        model: input.llm.getModel() as LanguageModel,
        ...providerOptionsArg,
        system: input.system,
        messages,
        tools: input.tools,
        stopWhen: stepCountIs(input.maxSteps),
        maxRetries: input.maxRetries,
        abortSignal: ctx.signal,
      });
      writer.merge(
        result.toUIMessageStream({
          onError,
          sendFinish: false,
          generateMessageId: () => ctx.messageId ?? generateId(),
        }),
      );

      const steps = await result.steps;
      const lastStep = steps.at(-1);
      const hitStepLimit =
        steps.length >= input.maxSteps &&
        (lastStep?.toolCalls.length ?? 0) > 0 &&
        (lastStep?.text.trim() ?? '') === '';
      if (!hitStepLimit || ctx.signal?.aborted) {
        writer.write({ type: 'finish' });
        return;
      }
      logger.info('agent.turn.finalize', { conversationId: ctx.conversationId, maxSteps: input.maxSteps });
      const priorMessages = (await result.response).messages;
      const finalize = streamText({
        model: input.llm.getModel() as LanguageModel,
        ...providerOptionsArg,
        system: input.system,
        maxRetries: input.maxRetries,
        abortSignal: ctx.signal,
        messages: [
          ...messages,
          ...priorMessages,
          { role: 'user', content: finalizationPrompt(input.maxSteps) },
        ],
      });
      writer.merge(finalize.toUIMessageStream({ onError, sendStart: false }));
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
      const system = options.systemPromptFor?.(ctx) ?? buildServerSystemPrompt(ctx);
      const { llm, logger, contextLimit, compactionReserved } = options;
      return streamTurn({
        ctx,
        messages,
        tools,
        system,
        llm,
        agent,
        logger,
        maxSteps,
        maxRetries,
        contextLimit,
        compactionReserved,
      });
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
        turn: ctx,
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
