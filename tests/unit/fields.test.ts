import { describe, expect, it } from 'vitest';
import { ValidationError } from '../../src/errors.ts';
import { validateCustomFields, validateFieldDefinition, type FieldDefinition } from '../../src/extensions/fields.ts';
import { customFieldContainment } from '../../src/extensions/repository.ts';

const def = (over: Partial<FieldDefinition> & Pick<FieldDefinition, 'key' | 'dataType'>): FieldDefinition => ({
  entityType: 'contact',
  label: over.key,
  required: false,
  options: {},
  status: 'active',
  version: 1,
  ...over,
});

const defs: FieldDefinition[] = [
  def({ key: 'tier', dataType: 'enum', options: { choices: ['gold', 'silver'] } }),
  def({ key: 'score', dataType: 'number', options: { min: 0, max: 100 } }),
  def({ key: 'vip', dataType: 'boolean' }),
  def({ key: 'renewal', dataType: 'date' }),
  def({ key: 'nickname', dataType: 'text', options: { maxLength: 5 } }),
  def({ key: 'region', dataType: 'text', required: true }),
  def({ key: 'legacy', dataType: 'text', status: 'deprecated' }),
];

function issues(fn: () => unknown): readonly string[] {
  try {
    fn();
  } catch (e) {
    if (e instanceof ValidationError) return e.issues;
    throw e;
  }
  return [];
}

describe('validateCustomFields', () => {
  it('accepts a valid document and returns only declared keys', () => {
    const out = validateCustomFields(
      defs,
      { tier: 'gold', score: 42, vip: true, renewal: '2027-02-28', nickname: 'Al', region: 'EU' },
      'replace',
    );
    expect(out).toEqual({ tier: 'gold', score: 42, vip: true, renewal: '2027-02-28', nickname: 'Al', region: 'EU' });
  });

  it('requires required fields on replace but not on patch', () => {
    expect(issues(() => validateCustomFields(defs, {}, 'replace'))).toContain('field "region" is required');
    expect(validateCustomFields(defs, { vip: false }, 'patch')).toEqual({ vip: false });
  });

  it.each([
    [{ unknown: 1 }, 'unknown field "unknown"'],
    [{ __proto__x: 1 }, 'unknown field "__proto__x"'],
    [{ tier: 'platinum' }, 'field "tier" must be one of the defined choices'],
    [{ score: 101 }, 'field "score" must be <= 100'],
    [{ score: Number.NaN }, 'field "score" must be a finite number'],
    [{ score: '5' }, 'field "score" must be a finite number'],
    [{ vip: 'yes' }, 'field "vip" must be a boolean'],
    [{ renewal: '2027-02-30' }, 'field "renewal" is not a valid date'],
    [{ renewal: '28/02/2027' }, 'field "renewal" must be a YYYY-MM-DD date'],
    [{ nickname: 'toolong' }, 'field "nickname" exceeds 5 characters'],
    [{ nickname: { $gt: '' } }, 'field "nickname" must be text'],
    [{ nickname: ['a'] }, 'field "nickname" must be text'],
    [{ legacy: 'x' }, 'field "legacy" is deprecated'],
    [{ region: null }, 'field "region" is required'],
  ])('rejects %j', (input, message) => {
    expect(issues(() => validateCustomFields(defs, input, 'patch'))).toContain(message);
  });

  it('allows clearing optional and deprecated fields with null', () => {
    expect(validateCustomFields(defs, { vip: null, legacy: null }, 'patch')).toEqual({ vip: null, legacy: null });
  });

  it('rejects non-object payloads', () => {
    for (const bad of [null, [], 'x', 3]) {
      expect(issues(() => validateCustomFields(defs, bad, 'patch'))).toEqual(['custom_fields must be an object']);
    }
  });

  it('enforces the serialized size limit', () => {
    const many: FieldDefinition[] = Array.from({ length: 10 }, (_, i) => def({ key: `f${i}`, dataType: 'text' }));
    const input = Object.fromEntries(many.map((d) => [d.key, 'x'.repeat(1900)]));
    expect(issues(() => validateCustomFields(many, input, 'patch'))[0]).toMatch(/exceeds 16384 bytes/);
  });
});

describe('validateFieldDefinition', () => {
  it('normalizes a valid enum definition', () => {
    expect(
      validateFieldDefinition({ entityType: 'contact', key: 'tier', label: 'Tier', dataType: 'enum', options: { choices: ['a'] } }),
    ).toMatchObject({ dataType: 'enum', required: false, options: { choices: ['a'] } });
  });

  it.each([
    [{ key: 'Bad-Key' }, 'key must match'],
    [{ entityType: 'contact; drop' }, 'entityType must match'],
    [{ dataType: 'json' }, 'dataType must be one of'],
    [{ dataType: 'enum', options: {} }, 'enum fields need'],
    [{ dataType: 'enum', options: { choices: ['a', 'a'] } }, 'enum choices must be unique'],
    [{ dataType: 'text', options: { maxLength: 999999 } }, 'maxLength must be an integer'],
    [{ dataType: 'number', options: { min: 5, max: 1 } }, 'min must be <= max'],
    [{ dataType: 'text', options: { evil: true } }, 'unknown option "evil"'],
    [{ label: '' }, 'label must be 1-200 characters'],
  ])('rejects %j', (over, message) => {
    const input = { entityType: 'contact', key: 'ok', label: 'Ok', dataType: 'text', ...over };
    expect(issues(() => validateFieldDefinition(input)).join('|')).toContain(message);
  });
});

describe('customFieldContainment', () => {
  it('builds a JSON document for a defined key with a value of the right type', () => {
    expect(customFieldContainment(defs, 'tier', 'gold')).toBe('{"tier":"gold"}');
    expect(customFieldContainment(defs, 'score', 7)).toBe('{"score":7}');
  });

  it('rejects undefined keys and wrongly typed values', () => {
    expect(() => customFieldContainment(defs, 'nope', 'x')).toThrow(ValidationError);
    expect(() => customFieldContainment(defs, 'score', '7')).toThrow(ValidationError);
  });
});
