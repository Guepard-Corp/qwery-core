import type { ClassifiableColumn, QueryRows } from '@qwery/domain';

export interface ConformanceFixture {
  datasourceId: string;
  table: string;
  setupStatements: string[];
  rows: QueryRows;
  sensitiveColumns: string[];
  catalogColumns: ClassifiableColumn[];
  knownRowValues: string[];
  regionCount: number;
}

const TABLE = 'conformance_customers';
const DATASOURCE_ID = 'conformance';
const CATALOG = [
  ['id', 'INTEGER'],
  ['email', 'VARCHAR'],
  ['full_name', 'VARCHAR'],
  ['phone', 'VARCHAR'],
  ['region', 'VARCHAR'],
  ['amount', 'INTEGER'],
] as const;

const CUSTOMERS = [
  {
    id: 1,
    email: 'ada.lovelace@conformance.test',
    fullName: 'Ada Lovelace',
    phone: '+33 6 01 02 03 01',
    region: 'eu',
    amount: 120,
  },
  {
    id: 2,
    email: 'alan.turing@conformance.test',
    fullName: 'Alan Turing',
    phone: '+33 6 01 02 03 02',
    region: 'eu',
    amount: 80,
  },
  {
    id: 3,
    email: 'grace.hopper@conformance.test',
    fullName: 'Grace Hopper',
    phone: '+1 202 555 0103',
    region: 'us',
    amount: 200,
  },
  {
    id: 4,
    email: 'katherine.johnson@conformance.test',
    fullName: 'Katherine Johnson',
    phone: '+1 202 555 0104',
    region: 'us',
    amount: 50,
  },
  {
    id: 5,
    email: 'edsger.dijkstra@conformance.test',
    fullName: 'Edsger Dijkstra',
    phone: '+31 6 1234 0105',
    region: 'eu',
    amount: 75,
  },
  {
    id: 6,
    email: 'radia.perlman@conformance.test',
    fullName: 'Radia Perlman',
    phone: '+65 8123 0106',
    region: 'apac',
    amount: 310,
  },
] as const;

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function createConformanceFixture(): ConformanceFixture {
  const insertValues = CUSTOMERS.map(
    (customer) =>
      `(${customer.id}, ${sqlString(customer.email)}, ${sqlString(customer.fullName)}, ${sqlString(customer.phone)}, ${sqlString(customer.region)}, ${customer.amount})`,
  ).join(', ');
  return {
    datasourceId: DATASOURCE_ID,
    table: TABLE,
    setupStatements: [
      `CREATE TABLE ${TABLE} (id INTEGER, email VARCHAR, full_name VARCHAR, phone VARCHAR, region VARCHAR, amount INTEGER)`,
      `INSERT INTO ${TABLE} VALUES ${insertValues}`,
    ],
    rows: CUSTOMERS.map((customer) => ({
      id: customer.id,
      email: customer.email,
      full_name: customer.fullName,
      phone: customer.phone,
      region: customer.region,
      amount: customer.amount,
    })),
    sensitiveColumns: [`${TABLE}.email`, `${TABLE}.full_name`, `${TABLE}.phone`],
    catalogColumns: CATALOG.map(([column, type]) => ({
      datasourceId: DATASOURCE_ID,
      table: TABLE,
      column,
      type,
    })),
    knownRowValues: CUSTOMERS.flatMap((customer) => [customer.email, customer.fullName, customer.phone]),
    regionCount: new Set(CUSTOMERS.map((customer) => customer.region)).size,
  };
}
