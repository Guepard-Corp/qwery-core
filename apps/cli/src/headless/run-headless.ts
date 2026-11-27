import {
  createHashingEmbedder,
  createInProcessOntologyProvider,
  createInProcessSchemaRetriever,
} from '@qwery/adapter-semantic-inprocess';
import { type AttachedDatasourceSummary, createAgentRuntime, routeAgent } from '@qwery/agent-factory-sdk';
import type { Datasource, ToolEvent } from '@qwery/domain';
import type { AttachState } from '../infra/datasources';
import type { LocalAppSummary } from '../infra/local-apps';
import type { SkillSummary } from '../infra/skills';
import type { SubagentSummary } from '../infra/subagents';
import type { AppServices } from '../services';
import type { HeadlessArgs } from './headless-args';

export const EXIT_OK = 0;
export const EXIT_USER_ERROR = 1;
export const EXIT_RUNTIME_ERROR = 2;

export type HeadlessExitCode = typeof EXIT_OK | typeof EXIT_USER_ERROR | typeof EXIT_RUNTIME_ERROR;

export interface HeadlessToolSummary {
  name: string;
  ok: boolean;
  rowCount?: number;
  error?: string;
}

export interface HeadlessOutcome {
  exitCode: HeadlessExitCode;
  stdout: string;
  stderr: string;
}

export interface HeadlessLocalResources {
  listApps(): Promise<LocalAppSummary[]>;
  listSkills(): Promise<SkillSummary[]>;
  listSubagents(): Promise<SubagentSummary[]>;
}

export type HeadlessServices = Pick<
  AppServices,
  'compute' | 'llm' | 'logger' | 'agentLimits' | 'configStore' | 'datasourceRepo' | 'attachedDatasources'
>;

class HeadlessFailure extends Error {
  constructor(
    message: string,
    readonly exitCode: HeadlessExitCode,
  ) {
    super(message);
  }
}

export function summarizeToolEvent(event: ToolEvent): HeadlessToolSummary {
  const output = event.output;
  if (event.status === 'error' || output?.kind === 'error') {
    return {
      name: event.name,
      ok: false,
      error: output?.kind === 'error' ? output.message : 'tool failed',
    };
  }
  if (output?.kind === 'runQuery' || output?.kind === 'present') {
    return { name: event.name, ok: event.status === 'done', rowCount: output.result.rowCount };
  }
  return { name: event.name, ok: event.status === 'done' };
}

function matchesReference(datasource: Datasource, reference: string): boolean {
  return datasource.id === reference || datasource.slug === reference || datasource.name === reference;
}

async function resolveDatasources(services: HeadlessServices, references: string[]): Promise<Datasource[]> {
  if (references.length === 0) return [];
  const all = await services.datasourceRepo.findAll();
  return references.map((reference) => {
    const matches = all.filter((datasource) => matchesReference(datasource, reference));
    if (matches.length === 0) throw new HeadlessFailure(`unknown datasource "${reference}"`, EXIT_USER_ERROR);
    if (matches.length > 1) {
      throw new HeadlessFailure(`datasource "${reference}" is ambiguous, pass its id`, EXIT_USER_ERROR);
    }
    return matches[0] as Datasource;
  });
}

async function attachAll(
  services: HeadlessServices,
  datasources: Datasource[],
): Promise<Array<AttachState & { status: 'attached' }>> {
  const attached: Array<AttachState & { status: 'attached' }> = [];
  for (const datasource of datasources) {
    const state = await services.attachedDatasources.attach(datasource);
    if (state.status !== 'attached') {
      const reason = state.status === 'error' ? state.error : state.status;
      throw new HeadlessFailure(
        `datasource "${datasource.name}" did not attach: ${reason}`,
        EXIT_RUNTIME_ERROR,
      );
    }
    attached.push(state);
  }
  return attached;
}

function toSummary(state: AttachState & { status: 'attached' }): AttachedDatasourceSummary {
  return {
    name: state.datasource.name,
    provider: state.datasource.datasource_provider,
    tables: state.tables.map((table) => ({ path: table.path, columns: table.columns })),
  };
}

async function orEmpty<T>(load: () => Promise<T[]>): Promise<T[]> {
  try {
    return await load();
  } catch {
    return [];
  }
}

function render(args: HeadlessArgs, answer: string, tools: HeadlessToolSummary[]): string {
  if (args.json) return `${JSON.stringify({ answer, tools })}\n`;
  return answer.endsWith('\n') ? answer : `${answer}\n`;
}

function failure(args: HeadlessArgs, error: HeadlessFailure): HeadlessOutcome {
  return {
    exitCode: error.exitCode,
    stdout: args.json ? `${JSON.stringify({ error: error.message })}\n` : '',
    stderr: `qwery: ${error.message}\n`,
  };
}

export async function runHeadless(
  services: HeadlessServices,
  local: HeadlessLocalResources,
  args: HeadlessArgs,
): Promise<HeadlessOutcome> {
  try {
    if (!services.configStore.getActiveProvider()) {
      throw new HeadlessFailure(
        'no LLM provider configured; run qwery and connect one with /models',
        EXIT_USER_ERROR,
      );
    }
    const datasources = await resolveDatasources(services, args.datasources);
    const attached = await attachAll(services, datasources);
    const [apps, skills, subagents] = await Promise.all([
      orEmpty(local.listApps),
      orEmpty(local.listSkills),
      orEmpty(local.listSubagents),
    ]);

    const toolEvents = new Map<string, ToolEvent>();
    const runtime = createAgentRuntime({
      toolProfile: 'cli',
      compute: services.compute,
      llm: services.llm,
      logger: services.logger,
      ...services.agentLimits,
    });
    const result = await runtime
      .runAgent({
        messages: [{ role: 'user', content: args.prompt }],
        agent: routeAgent(args.prompt),
        datasources: attached.map(toSummary),
        schemaProvider: { listSchemas: () => services.attachedDatasources.schemas() },
        visibilityConfig: services.configStore.read(),
        getAttachedDatasource: async () => attached[0]?.datasource ?? null,
        revealDatasourceSecrets: (datasource) =>
          services.datasourceRepo.revealSecrets(datasource.config as Record<string, unknown>),
        ontologyProvider: createInProcessOntologyProvider(),
        schemaRetriever: createInProcessSchemaRetriever(createHashingEmbedder()),
        apps,
        skills: skills.map((skill) => ({
          name: skill.name,
          description: skill.description,
          path: skill.path,
          agent: skill.agent,
        })),
        subagents: subagents.map((subagent) => ({
          name: subagent.name,
          description: subagent.description,
          baseAgent: subagent.baseAgent,
          tools: subagent.tools,
          prompt: subagent.prompt,
          path: subagent.path,
        })),
        onToolEvent: (event) => toolEvents.set(event.id, event),
        onToken: () => {},
      })
      .catch((err: unknown) => {
        throw new HeadlessFailure(
          `the agent failed: ${err instanceof Error ? err.message : String(err)}`,
          EXIT_RUNTIME_ERROR,
        );
      });
    const tools = [...toolEvents.values()].map(summarizeToolEvent);
    return { exitCode: EXIT_OK, stdout: render(args, result.text, tools), stderr: '' };
  } catch (err) {
    if (err instanceof HeadlessFailure) return failure(args, err);
    return failure(
      args,
      new HeadlessFailure(err instanceof Error ? err.message : String(err), EXIT_RUNTIME_ERROR),
    );
  }
}
