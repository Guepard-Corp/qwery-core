import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Datasource as DatasourceUseCases } from '@qwery/application';
import { createAttachedDatasourcesRegistry } from '@qwery/cli/datasources';
import { createDriverResolver } from '@qwery/cli/extension-drivers';
import { EXIT_OK, runHeadless } from '@qwery/cli/headless';
import '@qwery/extension-csv-local';
import type { UserConfig } from '@qwery/domain';
import { makeMockServices, makeToolCallModel } from './support/mock-services';

const dir = mkdtempSync(join(tmpdir(), 'qwery-headless-e2e-'));
const csv = join(dir, 'customers.csv');
writeFileSync(
  csv,
  'id,region,email\n1,EMEA,a@example.com\n2,EMEA,b@example.com\n3,AMER,c@example.com\n4,AMER,d@example.com\n',
);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const noLocal = { listApps: async () => [], listSkills: async () => [], listSubagents: async () => [] };

async function servicesWithCustomers(
  llm: ReturnType<typeof makeToolCallModel>,
  visibility: Omit<UserConfig, 'providers'> = {},
) {
  const base = makeMockServices({ persistence: 'sqlite-memory', llm });
  const configStore = {
    ...base.configStore,
    read: (): UserConfig => ({ providers: {}, ...visibility }),
    getActiveProvider: () => ({ id: 'ollama-local' as const, values: { model: 'mock' } }),
  };
  const attachedDatasources = createAttachedDatasourcesRegistry({
    compute: base.compute,
    datasourceRepo: base.datasourceRepo,
    logger: base.logger,
    telemetry: base.telemetry,
    drivers: createDriverResolver({
      installer: () => {
        throw new Error('the headless e2e never downloads a driver');
      },
    }),
  });
  await DatasourceUseCases.createDatasource(
    { datasourceRepo: base.datasourceRepo },
    {
      name: 'customers',
      description: 'headless e2e customers',
      datasource_provider: 'csv-local',
      datasource_driver: 'csv-local.duckdb',
      config: { path: csv, viewName: 'customers' },
    },
  );
  return { ...base, configStore, attachedDatasources };
}

describe('qwery -p (headless)', () => {
  test('attaches the named datasource, runs the aggregate query and reports it as JSON', async () => {
    const llm = makeToolCallModel(
      'runQuery',
      { sql: 'select count(*) as n from main.customers' },
      'There are 4 customers.',
    );
    const services = await servicesWithCustomers(llm);

    const outcome = await runHeadless(services, noLocal, {
      prompt: 'how many customers?',
      datasources: ['customers'],
      json: true,
    });

    expect(outcome.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(outcome.stdout)).toEqual({
      answer: 'There are 4 customers.',
      tools: [{ name: 'runQuery', ok: true, rowCount: 1 }],
    });
  });

  test('reports a query the validator refuses without failing the run', async () => {
    const llm = makeToolCallModel(
      'runQuery',
      { sql: 'select region, count(*) as n from main.customers group by region' },
      'That breakdown is not available.',
    );
    const services = await servicesWithCustomers(llm);

    const outcome = await runHeadless(services, noLocal, {
      prompt: 'customers by region',
      datasources: ['customers'],
      json: true,
    });

    const report = JSON.parse(outcome.stdout);
    expect(outcome.exitCode).toBe(EXIT_OK);
    expect(report.tools).toHaveLength(1);
    expect(report.tools[0]).toMatchObject({ name: 'runQuery', ok: false });
    expect(report.tools[0].error).toContain('GROUP BY');
  });

  test('allows a grouped count when the config sets modelVisibility to grouped', async () => {
    const llm = makeToolCallModel(
      'runQuery',
      { sql: 'select region, count(*) as n from main.customers group by region' },
      'Two regions.',
    );
    const services = await servicesWithCustomers(llm, { modelVisibility: 'grouped', minGroupSize: 2 });

    const outcome = await runHeadless(services, noLocal, {
      prompt: 'customers by region',
      datasources: ['customers'],
      json: true,
    });

    expect(outcome.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(outcome.stdout).tools).toEqual([{ name: 'runQuery', ok: true, rowCount: 2 }]);
  });
});
