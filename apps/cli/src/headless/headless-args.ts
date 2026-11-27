import { parseArgs } from 'node:util';

export interface HeadlessArgs {
  prompt: string;
  datasources: string[];
  json: boolean;
}

export type CliInvocation =
  | { mode: 'tui' }
  | { mode: 'headless'; args: HeadlessArgs }
  | { mode: 'invalid'; message: string };

export const HEADLESS_USAGE = 'usage: qwery -p "<prompt>" [--datasource <name|id>]... [--json]';

function asksForHeadless(argv: readonly string[]): boolean {
  return argv.some((arg) => arg === '-p' || arg === '--prompt' || arg.startsWith('--prompt='));
}

export function parseCliInvocation(argv: readonly string[]): CliInvocation {
  if (!asksForHeadless(argv)) return { mode: 'tui' };
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        prompt: { type: 'string', short: 'p' },
        datasource: { type: 'string', short: 'd', multiple: true },
        json: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    const prompt = values.prompt?.trim() ?? '';
    if (prompt.length === 0) return { mode: 'invalid', message: `the prompt is empty\n${HEADLESS_USAGE}` };
    return {
      mode: 'headless',
      args: { prompt, datasources: values.datasource ?? [], json: values.json ?? false },
    };
  } catch (err) {
    return { mode: 'invalid', message: `${(err as Error).message}\n${HEADLESS_USAGE}` };
  }
}
