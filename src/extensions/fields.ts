import { ValidationError } from '../errors.ts';
import { hasUnstorableText, UNSTORABLE_TEXT } from '../text.ts';

/**
 * Tenant-defined extension fields: pure validation logic (no I/O).
 *
 * Model: a module table has a `custom_fields jsonb` column. A tenant declares
 * field definitions per entity type. Writes are validated against the active
 * definitions; anything not declared is rejected. Values are scalars only.
 *
 * Limits (also partly enforced by database CHECK constraints):
 *  - field keys:            ^[a-z][a-z0-9_]{0,62}$
 *  - fields per entity:     MAX_FIELDS_PER_ENTITY
 *  - text length:           options.maxLength, capped at MAX_TEXT_LENGTH
 *  - enum choices:          1..MAX_ENUM_CHOICES, each 1..100 chars
 *  - serialized document:   MAX_DOCUMENT_BYTES (DB CHECK: 16384)
 *  - nesting:               none (flat object of scalars; DB CHECK enforces)
 */

export const FIELD_DATA_TYPES = ['text', 'number', 'boolean', 'date', 'enum'] as const;
export type FieldDataType = (typeof FIELD_DATA_TYPES)[number];

export const MAX_FIELDS_PER_ENTITY = 50;
export const MAX_TEXT_LENGTH = 2000;
export const MAX_ENUM_CHOICES = 100;
export const MAX_DOCUMENT_BYTES = 16_384;

export const IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface FieldOptions {
  readonly maxLength?: number;
  readonly choices?: readonly string[];
  readonly min?: number;
  readonly max?: number;
}

export interface FieldDefinition {
  readonly entityType: string;
  readonly key: string;
  readonly label: string;
  readonly dataType: FieldDataType;
  readonly required: boolean;
  readonly options: FieldOptions;
  readonly status: 'active' | 'deprecated';
  readonly version: number;
}

export type CustomFieldValue = string | number | boolean | null;
export type CustomFields = Readonly<Record<string, CustomFieldValue>>;

/** Validates a definition before it is stored. Returns normalized options. */
export function validateFieldDefinition(input: {
  entityType: string;
  key: string;
  label: string;
  dataType: string;
  required?: boolean;
  options?: unknown;
}): { entityType: string; key: string; label: string; dataType: FieldDataType; required: boolean; options: FieldOptions } {
  const issues: string[] = [];
  if (!IDENTIFIER.test(input.entityType)) issues.push('entityType must match ^[a-z][a-z0-9_]{0,62}$');
  if (!IDENTIFIER.test(input.key)) issues.push('key must match ^[a-z][a-z0-9_]{0,62}$');
  if (typeof input.label !== 'string' || input.label.length < 1 || input.label.length > 200) {
    issues.push('label must be 1-200 characters');
  }
  if (!(FIELD_DATA_TYPES as readonly string[]).includes(input.dataType)) {
    issues.push(`dataType must be one of ${FIELD_DATA_TYPES.join(', ')}`);
  }
  if (hasUnstorableText([input.label, input.options])) issues.push(UNSTORABLE_TEXT);
  const raw = input.options ?? {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) issues.push('options must be an object');
  const opts = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const allowedOptionKeys = new Set(['maxLength', 'choices', 'min', 'max']);
  for (const k of Object.keys(opts)) if (!allowedOptionKeys.has(k)) issues.push(`unknown option "${k}"`);

  const options: { maxLength?: number; choices?: string[]; min?: number; max?: number } = {};
  const dataType = input.dataType as FieldDataType;

  if (opts.maxLength !== undefined) {
    if (dataType !== 'text') issues.push('maxLength applies only to text fields');
    else if (!Number.isInteger(opts.maxLength) || (opts.maxLength as number) < 1 || (opts.maxLength as number) > MAX_TEXT_LENGTH) {
      issues.push(`maxLength must be an integer 1-${MAX_TEXT_LENGTH}`);
    } else options.maxLength = opts.maxLength as number;
  }
  for (const bound of ['min', 'max'] as const) {
    if (opts[bound] !== undefined) {
      if (dataType !== 'number') issues.push(`${bound} applies only to number fields`);
      else if (typeof opts[bound] !== 'number' || !Number.isFinite(opts[bound])) issues.push(`${bound} must be a finite number`);
      else options[bound] = opts[bound] as number;
    }
  }
  if (options.min !== undefined && options.max !== undefined && options.min > options.max) issues.push('min must be <= max');

  if (dataType === 'enum') {
    const choices = opts.choices;
    if (!Array.isArray(choices) || choices.length < 1 || choices.length > MAX_ENUM_CHOICES) {
      issues.push(`enum fields need 1-${MAX_ENUM_CHOICES} choices`);
    } else if (!choices.every((c) => typeof c === 'string' && c.length >= 1 && c.length <= 100)) {
      issues.push('enum choices must be strings of 1-100 characters');
    } else if (new Set(choices).size !== choices.length) {
      issues.push('enum choices must be unique');
    } else options.choices = [...choices];
  } else if (opts.choices !== undefined) {
    issues.push('choices apply only to enum fields');
  }

  if (issues.length) throw new ValidationError(issues);
  return {
    entityType: input.entityType,
    key: input.key,
    label: input.label,
    dataType,
    required: input.required ?? false,
    options,
  };
}

/**
 * Validates a custom-field payload for a create (mode "replace": required
 * fields must be present) or a partial update (mode "patch"). Returns the
 * normalized object to store. Unknown or deprecated keys are rejected; `null`
 * clears a non-required field.
 */
export function validateCustomFields(
  definitions: readonly FieldDefinition[],
  input: unknown,
  mode: 'replace' | 'patch',
): Record<string, CustomFieldValue> {
  if (input === undefined) input = {};
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ValidationError(['custom_fields must be an object']);
  }
  const byKey = new Map(definitions.map((d) => [d.key, d]));
  const issues: string[] = [];
  const out: Record<string, CustomFieldValue> = {};

  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const def = byKey.get(key);
    if (!def) {
      issues.push(`unknown field "${key}"`);
      continue;
    }
    if (def.status !== 'active' && value !== null) {
      issues.push(`field "${key}" is deprecated`);
      continue;
    }
    if (value === null) {
      if (def.required) issues.push(`field "${key}" is required`);
      else out[key] = null;
      continue;
    }
    const issue = checkValue(def, value);
    if (issue) issues.push(issue);
    else out[key] = value as CustomFieldValue;
  }

  if (mode === 'replace') {
    for (const def of definitions) {
      if (def.status === 'active' && def.required && !(def.key in out)) issues.push(`field "${def.key}" is required`);
    }
  }

  if (issues.length) throw new ValidationError(issues);
  if (Buffer.byteLength(JSON.stringify(out)) > MAX_DOCUMENT_BYTES) {
    throw new ValidationError([`custom_fields exceeds ${MAX_DOCUMENT_BYTES} bytes`]);
  }
  return out;
}

function checkValue(def: FieldDefinition, value: unknown): string | null {
  switch (def.dataType) {
    case 'text': {
      if (typeof value !== 'string') return `field "${def.key}" must be text`;
      const max = def.options.maxLength ?? MAX_TEXT_LENGTH;
      if (hasUnstorableText(value)) return `field "${def.key}": ${UNSTORABLE_TEXT}`;
      if (value.length > max) return `field "${def.key}" exceeds ${max} characters`;
      return null;
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return `field "${def.key}" must be a finite number`;
      if (def.options.min !== undefined && value < def.options.min) return `field "${def.key}" must be >= ${def.options.min}`;
      if (def.options.max !== undefined && value > def.options.max) return `field "${def.key}" must be <= ${def.options.max}`;
      return null;
    }
    case 'boolean':
      return typeof value === 'boolean' ? null : `field "${def.key}" must be a boolean`;
    case 'date': {
      if (typeof value !== 'string' || !ISO_DATE.test(value)) return `field "${def.key}" must be a YYYY-MM-DD date`;
      const d = new Date(`${value}T00:00:00Z`);
      if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) return `field "${def.key}" is not a valid date`;
      return null;
    }
    case 'enum':
      return typeof value === 'string' && (def.options.choices ?? []).includes(value)
        ? null
        : `field "${def.key}" must be one of the defined choices`;
  }
}
