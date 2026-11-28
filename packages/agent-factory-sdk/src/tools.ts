import {
  AgentQueryRejectedError,
  type AgentResultShape,
  type AggregateAnswer,
  type Compute,
  type Datasource,
  type Logger,
  ModelSafeError,
  type ModelVisibilityConfig,
  type OntologyProvider,
  type QueryResult,
  resolveConfiguredVisibility,
  resolveUserColumnTags,
  type SchemaRetriever,
  type ToolEvent,
  toDescribeOutput,
  toModelError,
  toModelOutput,
  validateAgentAnswer,
  validateAgentQuery,
  validateExternalAccess,
} from '@qwery/domain';
import { tool } from 'ai';
import { z } from 'zod';
import { createFileLocks, editFile, type FileLocks } from './edit-tool';
import { renderTemplate, validateTemplateColumns } from './mustache-helpers';
import { resolveResultShape, type TurnShapeContext } from './server-tools';
import { readFileSafe, runBash, writeFileSafe } from './system-tools';
import {
  createCompareQueryRewriteTool,
  createDetectDbEngineTool,
  createExplainQueryPlanTool,
  createGetBloatEstimatesTool,
  createGetIndexHealthTool,
  createGetInfraRuntimeSignalsTool,
  createGetLockAndBlockingAnalysisTool,
  createGetRecentDbLogsTool,
  createGetReplicationHealthTool,
  createGetStatisticsHealthTool,
  createGetTableHealthTool,
  createGetTopSlowQueriesTool,
} from './tools/db-audit';
import { createExpandSchemaTool } from './tools/expand-schema';
import { createSourceAwareCompute } from './tools/pg-native';
import { createSchemaTool, type DatasourceSchemaProvider } from './tools/schema';
import { createSearchSchemaTool } from './tools/search-schema';
import { createTracker } from './tools/track';
import { createValidateQueryTool } from './tools/validate-query';
import { createValidateRemediationInGfsCliTool } from './tools/validate-remediation-in-gfs-cli';

export interface BuildToolsOptions {
  compute: Compute;
  onEvent: (event: ToolEvent) => void;
  turn?: TurnShapeContext;
  visibilityConfig?: ModelVisibilityConfig;
  /** Native schema introspection over attached datasources (for the `schema` tool). */
  schemaProvider?: DatasourceSchemaProvider;
  /** Optional semantic-layer ontology port; enables the `validateQuery` tool when present. */
  ontologyProvider?: OntologyProvider;
  /** Optional semantic-layer retriever; enables the `searchSchema` tool when present. */
  schemaRetriever?: SchemaRetriever;
  /** Current session id, used to scope isolated GFS validation repos. */
  sessionId?: string;
  /** Resolve the attached datasource the audit agent should validate against. */
  getAttachedDatasource?: () => Promise<Datasource | null>;
  /** Reveal datasource secrets for tools that need a native PostgreSQL URL. */
  revealDatasourceSecrets?: (datasource: Datasource) => Promise<Record<string, unknown>>;
  /**
   * Route the agent's ad-hoc `runQuery`/`present`/`describeQuery` SQL to the
   * attached source PostgreSQL instead of the DuckDB compute. Set for the
   * PostgreSQL-specialist agents, whose SQL uses catalog functions DuckDB lacks.
   * Non-PostgreSQL datasources transparently fall back to DuckDB.
   */
  preferSourceEngine?: boolean;
  logger?: Logger;
  signal?: AbortSignal;
  fileLocks?: FileLocks;
}

function modelErrorText(err: unknown): string {
  const output = toModelError(err);
  return output.ok ? '[engine-error] The query failed in the engine.' : output.error;
}

function statementOf(sql: string): string {
  return sql.trim().replace(/;\s*$/, '');
}

function ensureAllowed(verdict: ReturnType<typeof validateAgentQuery>): void {
  if (!verdict.ok) throw new AgentQueryRejectedError(verdict);
}

export async function resolveCliResultShape(
  schemaProvider: DatasourceSchemaProvider | undefined,
  turn: TurnShapeContext | undefined,
  visibilityConfig: ModelVisibilityConfig | undefined,
): Promise<AgentResultShape> {
  if (turn) return resolveResultShape(turn, schemaProvider);
  const infos = schemaProvider ? await schemaProvider.listSchemas().catch(() => undefined) : undefined;
  const datasourceIds = (infos ?? []).map((info) => info.datasourceId);
  const config = visibilityConfig ?? {};
  const ctx: TurnShapeContext = {
    datasourceIds,
    visibility: resolveConfiguredVisibility(config, datasourceIds),
    classifications: resolveUserColumnTags(config, datasourceIds).map((tag) => ({ ...tag, reason: 'user' })),
  };
  return resolveResultShape(ctx, infos ? { listSchemas: async () => infos } : undefined);
}

export async function runShapedQuery(
  compute: Compute,
  sql: string,
  shape: AgentResultShape,
): Promise<{ answer: AggregateAnswer; result: QueryResult }> {
  const statement = statementOf(sql);
  ensureAllowed(validateAgentQuery(statement, shape));
  const rowLimit = shape.shape === 'aggregate' ? 2 : shape.maxGroups + 1;
  const result = await compute.runSql(`SELECT * FROM (${statement}) AS agent_answer LIMIT ${rowLimit}`);
  if (shape.shape === 'aggregate' && result.rows.length !== 1) {
    throw new AgentQueryRejectedError({
      ok: false,
      code: 'too-many-rows',
      reason: 'An aggregate query must return exactly one row; use present for tabular output.',
    });
  }
  const answer: AggregateAnswer =
    shape.shape === 'aggregate'
      ? { shape: 'aggregate', row: result.rows[0] ?? {} }
      : { shape: 'groups', groups: result.rows };
  ensureAllowed(validateAgentAnswer(answer, shape, statement));
  return { answer, result };
}

export function buildTools({
  compute,
  onEvent,
  schemaProvider,
  ontologyProvider,
  schemaRetriever,
  sessionId,
  getAttachedDatasource,
  revealDatasourceSecrets,
  preferSourceEngine,
  logger,
  signal,
  fileLocks = createFileLocks(),
  turn,
  visibilityConfig,
}: BuildToolsOptions) {
  const track = createTracker(onEvent);
  const queryTrack = createTracker(onEvent, modelErrorText);
  let turnShape: Promise<AgentResultShape> | undefined;
  const shapeOfTurn = () => {
    turnShape ??= resolveCliResultShape(schemaProvider, turn, visibilityConfig);
    return turnShape;
  };

  // `runQuery`/`present`/`describeQuery` run user-facing SQL. For source-engine
  // agents, route that SQL to the native PostgreSQL connection (falling back to
  // DuckDB when the source isn't PostgreSQL); other agents use DuckDB directly.
  const queryCompute =
    preferSourceEngine && getAttachedDatasource
      ? createSourceAwareCompute(compute, { getAttachedDatasource, revealDatasourceSecrets })
      : compute;

  return {
    schema: createSchemaTool({ track, schemaProvider }),

    searchSchema: createSearchSchemaTool({ track, schemaProvider, schemaRetriever, ontologyProvider }),

    expandSchema: createExpandSchemaTool({ track, schemaProvider }),

    validateQuery: createValidateQueryTool({ track, schemaProvider, ontologyProvider }),

    detectDbEngine: createDetectDbEngineTool({ compute, track }),

    getTopSlowQueries: createGetTopSlowQueriesTool({ compute, track }),

    explainQueryPlan: createExplainQueryPlanTool({
      compute,
      track,
      getAttachedDatasource,
      revealDatasourceSecrets,
    }),

    compareQueryRewrite: createCompareQueryRewriteTool({
      compute,
      track,
      getAttachedDatasource,
      revealDatasourceSecrets,
    }),

    getIndexHealth: createGetIndexHealthTool({ compute, track }),

    getTableHealth: createGetTableHealthTool({ compute, track }),

    getInfraRuntimeSignals: createGetInfraRuntimeSignalsTool({ compute, track }),

    getRecentDbLogs: createGetRecentDbLogsTool({ compute, track }),

    getLockAndBlockingAnalysis: createGetLockAndBlockingAnalysisTool({ compute, track }),

    getStatisticsHealth: createGetStatisticsHealthTool({ compute, track }),

    getBloatEstimates: createGetBloatEstimatesTool({
      compute,
      track,
      getAttachedDatasource,
      revealDatasourceSecrets,
    }),

    getReplicationHealth: createGetReplicationHealthTool({ compute, track }),

    validateRemediationInGfsCli: createValidateRemediationInGfsCliTool({
      sessionId,
      signal,
      logger:
        logger ??
        ({
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: () => {},
        } as Logger),
      track,
      getAttachedDatasource,
      revealDatasourceSecrets,
    }),

    runQuery: tool({
      description:
        'Run an aggregate query and return its result to the assistant. Every projected column must be an aggregate (COUNT, SUM, AVG, MIN, MAX, ...). When the configured visibility allows groups, GROUP BY is accepted on non-sensitive columns, with at most the configured number of groups and a COUNT(*) AS <name> projection; groups smaller than the configured minimum are refused. A sensitive column may only appear as COUNT(column). Files and network functions are never allowed. Refusals say what to change. For tabular output, use present.',
      inputSchema: z.object({ sql: z.string().describe('Aggregate SQL.') }),
      execute: async ({ sql }) =>
        queryTrack('runQuery', { sql }, async () => {
          const shape = await shapeOfTurn();
          const { answer, result } = await runShapedQuery(queryCompute, sql, shape);
          const row = answer.shape === 'aggregate' ? answer.row : (answer.groups[0] ?? {});
          return {
            ui: { kind: 'runQuery', sql, row, result },
            llm: toModelOutput(answer),
          };
        }),
    }),

    describeQuery: tool({
      description:
        'Preview the OUTPUT schema (columns + types) of a query WITHOUT executing it. Use this when you plan to call present and need to know the column names to write a Mustache template. Privacy-safe: no row data is exposed.',
      inputSchema: z.object({ sql: z.string() }),
      execute: async ({ sql }) =>
        queryTrack('describeQuery', { sql }, async () => {
          ensureAllowed(validateExternalAccess(sql));
          const schema = await queryCompute.describeSql(sql);
          return {
            ui: { kind: 'describeQuery', sql, schema },
            llm: toDescribeOutput(schema),
          };
        }),
    }),

    present: tool({
      description:
        'Execute a SQL query AND render its result to the user via a Mustache template. You never see the rows; the user sees the rendered output. The template has access to: `rows` (array), `first` (rows[0]), `rowCount`, `table` (aligned table), and helpers `money`, `int`, `pct`, `date`. Example template: "Top countries:\\n{{table}}". Use this for any non-aggregate / multi-row output.',
      inputSchema: z.object({
        sql: z.string(),
        template: z.string().describe('A Mustache template using columns from the query result.'),
      }),
      execute: async ({ sql, template }) =>
        queryTrack('present', { sql, template }, async () => {
          ensureAllowed(validateExternalAccess(sql));
          const result = await queryCompute.runSql(sql);
          const columnNames = result.columns;
          const unknown = validateTemplateColumns(template, columnNames);
          if (unknown.length > 0) {
            throw new ModelSafeError(
              'template-columns',
              `Template references unknown columns: ${unknown.map((name) => `\`${name}\``).join(', ')}. Available columns: ${columnNames.map((name) => `\`${name}\``).join(', ')}.`,
            );
          }
          const rendered = renderTemplate(template, result.rows);
          return {
            ui: { kind: 'present', sql, template, rendered, result },
            llm: { ok: true as const, rowCount: result.rowCount },
          };
        }),
    }),

    bash: tool({
      description:
        'Run a shell command via bash. Runs with cwd pinned to the workspace, killed after 30s, output capped at 64KB. Use for scripts, file listings, git status, build commands. NEVER use it to read row data from data files (csv/parquet/json/sqlite) — use schema/runQuery/present instead so the privacy boundary holds.',
      inputSchema: z.object({
        command: z.string().describe('The bash command to run (single string, runs via `bash -c`).'),
      }),
      execute: async ({ command }) =>
        track('bash', { command }, async () => {
          const result = await runBash(command);
          return {
            ui: {
              kind: 'bash',
              command,
              stdout: result.stdout,
              stderr: result.stderr,
              exitCode: result.exitCode,
            },
            llm: {
              ok: result.exitCode === 0,
              exitCode: result.exitCode,
              stdout: result.stdout,
              stderr: result.stderr,
              truncated: result.truncated,
            },
          };
        }),
    }),

    read: tool({
      description:
        'Read a file from the workspace or ~/.qwery/cache. Returns up to 64KB of UTF-8 content. Use for scripts, configs, READMEs, schemas. NEVER use it to peek at data files (csv/parquet/json/sqlite rows) — use schema/runQuery/present instead.',
      inputSchema: z.object({
        path: z.string().describe('Workspace-relative or absolute path inside the workspace / cache root.'),
      }),
      execute: async ({ path: target }) =>
        track('read', { path: target }, async () => {
          const result = await readFileSafe(target);
          return {
            ui: {
              kind: 'read',
              path: result.path,
              bytes: result.bytes,
              truncated: result.truncated,
              preview: result.content,
            },
            llm: {
              ok: true as const,
              path: result.path,
              content: result.content,
              bytes: result.bytes,
              truncated: result.truncated,
            },
          };
        }),
    }),

    write: tool({
      description:
        'Write a file inside the workspace or ~/.qwery/cache. Content is UTF-8, max 1MB. Parent directories are created as needed. Use to save scripts, configs, generated artifacts. Refuses any path outside the allowed roots. PREFER `edit` over `write` when modifying an existing file — `write` replaces the entire file.',
      inputSchema: z.object({
        path: z.string().describe('Workspace-relative or absolute path inside the workspace / cache root.'),
        content: z.string().describe('UTF-8 file content.'),
      }),
      execute: async ({ path: target, content }) =>
        track('write', { path: target, content }, async () => {
          const result = await writeFileSafe(target, content);
          return {
            ui: { kind: 'write', path: result.path, bytes: result.bytes },
            llm: { ok: true as const, path: result.path, bytes: result.bytes },
          };
        }),
    }),

    edit: tool({
      description:
        'Apply one or more targeted replacements to an existing file in the workspace. Each edit specifies an exact `oldText` to find (must be unique in the file) and the `newText` to replace it with. All edits are validated against the original file first — if any oldText is missing or non-unique, NONE are applied (atomic). Use `edit` instead of `write` whenever you only want to change a portion of an existing file; you keep the rest of the file untouched and avoid wasting tokens rewriting it.',
      inputSchema: z.object({
        path: z.string().describe('Workspace-relative or absolute path to an existing file.'),
        edits: z
          .array(
            z.object({
              oldText: z
                .string()
                .min(1)
                .describe(
                  'Exact text to find — must be unique in the file. Include enough surrounding context to be unambiguous.',
                ),
              newText: z.string().describe('Replacement text for this edit.'),
            }),
          )
          .min(1)
          .describe(
            'One or more targeted replacements. Each match is computed against the original file (not incrementally), so do NOT chain edits where one depends on another applied first — merge them into a single edit instead.',
          ),
      }),
      execute: async ({ path: target, edits }) =>
        track('edit', { path: target, edits }, async () => {
          const result = await editFile(target, edits, fileLocks);
          return {
            ui: {
              kind: 'edit',
              path: result.path,
              appliedEdits: result.appliedEdits,
              bytesBefore: result.bytesBefore,
              bytesAfter: result.bytesAfter,
              diff: result.diff,
            },
            llm: {
              ok: true as const,
              path: result.path,
              appliedEdits: result.appliedEdits,
              bytesBefore: result.bytesBefore,
              bytesAfter: result.bytesAfter,
            },
          };
        }),
    }),
  };
}
