import { DEFAULT_MAX_GROUPS, type ModelVisibility, STRICT_VISIBILITY } from './agent-contracts';
import type { UserColumnTag } from './column-classification';
import { clampMaxGroups, clampMinGroupSize, effectiveVisibility } from './model-visibility';

export type ModelVisibilitySetting = 'strict' | 'grouped';

export interface ConfiguredColumnTag {
  table: string;
  column: string;
  sensitive: boolean;
}

export interface DatasourceVisibilityOverride {
  modelVisibility?: ModelVisibilitySetting;
  maxGroups?: number;
  minGroupSize?: number;
  columnTags?: ConfiguredColumnTag[];
}

export interface ModelVisibilityConfig {
  modelVisibility?: ModelVisibilitySetting;
  maxGroups?: number;
  minGroupSize?: number;
  datasourceVisibility?: Record<string, DatasourceVisibilityOverride>;
}

function settingToLevel(setting: unknown): ModelVisibility['level'] {
  return setting === 'grouped' ? 'B' : 'A';
}

function toVisibility(setting: unknown, maxGroups: unknown, minGroupSize: unknown): ModelVisibility {
  return {
    level: settingToLevel(setting),
    maxGroups: typeof maxGroups === 'number' ? clampMaxGroups(maxGroups) : DEFAULT_MAX_GROUPS,
    minGroupSize: clampMinGroupSize(typeof minGroupSize === 'number' ? minGroupSize : undefined),
  };
}

function datasourceOverride(
  config: ModelVisibilityConfig,
  datasourceId: string,
): DatasourceVisibilityOverride | undefined {
  const overrides = config.datasourceVisibility;
  if (overrides === null || typeof overrides !== 'object') return undefined;
  const override = Object.hasOwn(overrides, datasourceId) ? overrides[datasourceId] : undefined;
  return override !== null && typeof override === 'object' ? override : undefined;
}

export function resolveConfiguredVisibility(
  config: ModelVisibilityConfig,
  datasourceIds: readonly string[] = [],
): ModelVisibility {
  if (config === null || typeof config !== 'object') {
    return { ...STRICT_VISIBILITY, minGroupSize: clampMinGroupSize(undefined) };
  }
  const base = toVisibility(config.modelVisibility, config.maxGroups, config.minGroupSize);
  const narrowers = datasourceIds.map((datasourceId) => {
    const override = datasourceOverride(config, datasourceId);
    if (!override) return base;
    return toVisibility(
      override.modelVisibility ?? config.modelVisibility,
      override.maxGroups ?? config.maxGroups,
      override.minGroupSize ?? config.minGroupSize,
    );
  });
  return effectiveVisibility(base, undefined, narrowers);
}

function isColumnTag(tag: unknown): tag is ConfiguredColumnTag {
  if (tag === null || typeof tag !== 'object') return false;
  const candidate = tag as Record<string, unknown>;
  return (
    typeof candidate.table === 'string' &&
    typeof candidate.column === 'string' &&
    typeof candidate.sensitive === 'boolean'
  );
}

export function resolveUserColumnTags(
  config: ModelVisibilityConfig,
  datasourceIds: readonly string[],
): UserColumnTag[] {
  if (config === null || typeof config !== 'object') return [];
  return datasourceIds.flatMap((datasourceId) => {
    const tags = datasourceOverride(config, datasourceId)?.columnTags;
    if (!Array.isArray(tags)) return [];
    return tags
      .filter(isColumnTag)
      .map(({ table, column, sensitive }) => ({ datasourceId, table, column, sensitive }));
  });
}
