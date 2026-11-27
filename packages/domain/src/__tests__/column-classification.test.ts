import { describe, expect, test } from 'bun:test';
import {
  type ClassifiableColumn,
  classifyColumns,
  detectSensitiveColumns,
  isLikelyPersonalData,
  mergeClassifications,
} from '../column-classification';

const column = (name: string, type = 'VARCHAR'): ClassifiableColumn => ({
  datasourceId: 'ds',
  table: 'people',
  column: name,
  type,
});

describe('isLikelyPersonalData flags common personal data', () => {
  test.each([
    'email',
    'contact_email',
    'EmailAddress',
    'phone',
    'mobile_number',
    'phoneNumber',
    'first_name',
    'LastName',
    'full_name',
    'surname',
    'customer_name',
    'username',
    'address',
    'street',
    'billing_address_line1',
    'zip_code',
    'postcode',
    'ssn',
    'national_id',
    'social_security_number',
    'iban',
    'card_number',
    'creditCard',
    'ip_address',
    'client_ip',
    'dob',
    'date_of_birth',
    'birthdate',
    'passport_number',
    'tax_id',
    'driver_license',
  ])('%s', (name) => {
    expect(isLikelyPersonalData(column(name))).toBe(true);
  });

  test('an INET column is sensitive whatever its name', () => {
    expect(isLikelyPersonalData(column('origin', 'INET'))).toBe(true);
  });
});

describe('isLikelyPersonalData leaves analytical columns alone', () => {
  test.each([
    'id',
    'region',
    'country',
    'city',
    'amount',
    'created_at',
    'product_name',
    'plan',
    'status',
    'shipping',
  ])('%s', (name) => {
    expect(isLikelyPersonalData(column(name))).toBe(false);
  });
});

describe('detectSensitiveColumns', () => {
  test('returns detector classifications only for flagged columns', () => {
    expect(detectSensitiveColumns([column('email'), column('region')])).toEqual([
      { datasourceId: 'ds', table: 'people', column: 'email', sensitive: true, reason: 'detector' },
    ]);
  });

  test('an empty schema yields no classification', () => {
    expect(detectSensitiveColumns([])).toEqual([]);
  });
});

describe('mergeClassifications', () => {
  test('a user tag overrides the detector, case-insensitively', () => {
    const detected = detectSensitiveColumns([column('Email')]);
    const merged = mergeClassifications(detected, [
      { datasourceId: 'ds', table: 'PEOPLE', column: 'email', sensitive: false },
    ]);
    expect(merged).toEqual([
      { datasourceId: 'ds', table: 'PEOPLE', column: 'email', sensitive: false, reason: 'user' },
    ]);
  });

  test('a user tag marks a column the detector missed', () => {
    const merged = classifyColumns(
      [column('nickname_hash')],
      [{ datasourceId: 'ds', table: 'people', column: 'nickname_hash', sensitive: true }],
    );
    expect(merged).toEqual([
      { datasourceId: 'ds', table: 'people', column: 'nickname_hash', sensitive: true, reason: 'user' },
    ]);
  });

  test('tags on another datasource do not apply', () => {
    const merged = classifyColumns(
      [column('email')],
      [{ datasourceId: 'other', table: 'people', column: 'email', sensitive: false }],
    );
    expect(merged.filter((classification) => classification.sensitive)).toHaveLength(1);
  });
});
