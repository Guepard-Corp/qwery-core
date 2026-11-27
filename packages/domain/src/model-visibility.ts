import {
  type AgentResultShape,
  type AggregateAnswer,
  type ColumnClassification,
  DEFAULT_MAX_GROUPS,
  DEFAULT_MIN_GROUP_SIZE,
  MAX_GROUPS_LIMIT,
  MIN_GROUP_SIZE_FLOOR,
  MIN_GROUP_SIZE_LIMIT,
  type ModelVisibility,
  type ModelVisibleOutput,
  type TurnContext,
} from './agent-contracts';
import { type ClassifiableColumn, detectSensitiveColumns } from './column-classification';
import { classifyEngineError, ENGINE_ERROR_SENTENCES, ModelSafeError } from './model-safe-error';
import type { QuerySchema } from './query-result';

export function clampMaxGroups(maxGroups: number | undefined): number {
  if (maxGroups === undefined || !Number.isFinite(maxGroups)) return DEFAULT_MAX_GROUPS;
  return Math.min(MAX_GROUPS_LIMIT, Math.max(1, Math.floor(maxGroups)));
}

export function clampMinGroupSize(minGroupSize: number | undefined): number {
  if (minGroupSize === undefined || !Number.isFinite(minGroupSize)) return DEFAULT_MIN_GROUP_SIZE;
  return Math.min(MIN_GROUP_SIZE_LIMIT, Math.max(MIN_GROUP_SIZE_FLOOR, Math.ceil(minGroupSize)));
}

export function effectiveVisibility(
  organization: ModelVisibility,
  project?: ModelVisibility,
  datasources?: ModelVisibility | readonly ModelVisibility[],
): ModelVisibility {
  const narrowers = datasources === undefined ? [] : Array.isArray(datasources) ? datasources : [datasources];
  const scopes = [organization, project, ...narrowers].filter(
    (scope): scope is ModelVisibility => scope !== undefined,
  );
  const level = scopes.every((scope) => scope.level === 'B') ? 'B' : 'A';
  const maxGroups = Math.min(...scopes.map((scope) => clampMaxGroups(scope.maxGroups)));
  const minGroupSize = Math.max(...scopes.map((scope) => clampMinGroupSize(scope.minGroupSize)));
  return { level, maxGroups, minGroupSize };
}

export function sensitiveColumnNames(classifications: readonly ColumnClassification[]): string[] {
  return classifications
    .filter((classification) => classification.sensitive)
    .map((classification) => `${classification.table}.${classification.column}`);
}

export function toAgentResultShape(
  visibility: ModelVisibility,
  classifications: readonly ColumnClassification[],
): AgentResultShape {
  const sensitiveColumns = sensitiveColumnNames(classifications);
  if (visibility.level === 'A') {
    return sensitiveColumns.length > 0 ? { shape: 'aggregate', sensitiveColumns } : { shape: 'aggregate' };
  }
  return {
    shape: 'groups',
    maxGroups: clampMaxGroups(visibility.maxGroups),
    minGroupSize: clampMinGroupSize(visibility.minGroupSize),
    sensitiveColumns,
  };
}

export function turnResultShape(
  ctx: Pick<TurnContext, 'visibility' | 'classifications' | 'datasourceIds'>,
  catalogColumns: readonly ClassifiableColumn[] = [],
): AgentResultShape {
  const attached = new Set(ctx.datasourceIds);
  const classifications = [
    ...ctx.classifications.filter((classification) => attached.has(classification.datasourceId)),
    ...detectSensitiveColumns(catalogColumns.filter((column) => attached.has(column.datasourceId))),
  ];
  const shape = toAgentResultShape(ctx.visibility, classifications);
  if (!shape.sensitiveColumns) return shape;
  return { ...shape, sensitiveColumns: [...new Set(shape.sensitiveColumns)] };
}

export function toModelOutput(answer: AggregateAnswer): ModelVisibleOutput {
  if (answer.shape === 'aggregate') return { ok: true, row: answer.row };
  return { ok: true, groups: answer.groups };
}

export function toPresentOutput(reference: { rowCount: number }): ModelVisibleOutput {
  return { ok: true, rowCount: reference.rowCount };
}

export function toDescribeOutput(schema: QuerySchema): ModelVisibleOutput {
  return { ok: true, columns: schema.columns.map(({ name, type }) => ({ name, type })) };
}

export function toModelError(error: unknown): ModelVisibleOutput {
  if (error instanceof ModelSafeError) {
    return { ok: false, error: `[${error.code}] ${redactLiterals(error.message)}` };
  }
  const code = classifyEngineError(error instanceof Error ? error.message : String(error));
  return { ok: false, error: `[${code}] ${ENGINE_ERROR_SENTENCES[code]}` };
}

export function redactLiterals(message: string): string {
  return message.replace(/'(?:[^']|'')*'/g, "'…'");
}
