import type { ModelVisibleOutput } from '@qwery/domain';

export type RecordedTool = 'runQuery' | 'describeQuery' | 'present';

export interface RecordedOutput {
  tool: RecordedTool;
  sql: string;
  output: ModelVisibleOutput;
}

export class RecordingModel {
  readonly received: RecordedOutput[] = [];

  receive(tool: RecordedTool, sql: string, output: ModelVisibleOutput): ModelVisibleOutput {
    this.received.push({ tool, sql, output });
    return output;
  }
}

export interface RowLevelLeak {
  tool: RecordedTool;
  sql: string;
  value: string;
}

function serialize(output: ModelVisibleOutput): string {
  return JSON.stringify(output, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));
}

export function findRowLevelData(
  recorded: readonly RecordedOutput[],
  knownRowValues: readonly string[],
): RowLevelLeak[] {
  const needles = knownRowValues.filter((value) => value.length > 0).map((value) => value.toLowerCase());
  return recorded.flatMap(({ tool, sql, output }) => {
    const haystack = serialize(output).toLowerCase();
    return needles.filter((needle) => haystack.includes(needle)).map((value) => ({ tool, sql, value }));
  });
}

export class RowLevelDataLeakError extends Error {
  readonly leaks: RowLevelLeak[];

  constructor(leaks: RowLevelLeak[]) {
    super(
      `The model received row-level data in ${leaks.length} place(s): ${leaks
        .map((leak) => `${leak.tool} <- ${leak.sql}`)
        .join('; ')}`,
    );
    this.name = 'RowLevelDataLeakError';
    this.leaks = leaks;
  }
}

export function assertNoRowLevelData(
  recorded: readonly RecordedOutput[],
  knownRowValues: readonly string[],
): void {
  const leaks = findRowLevelData(recorded, knownRowValues);
  if (leaks.length > 0) throw new RowLevelDataLeakError(leaks);
}
