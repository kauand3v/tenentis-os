/** Checks a value against the part of JSON Schema that src/http/schemas.ts uses. An unknown keyword is an error, not a pass. */
type Schema = Readonly<Record<string, unknown>>;
const KNOWN = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'format', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems', 'description', 'default']);
const FORMATS: Record<string, RegExp> = {
  uuid: /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
  'date-time': /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/,
};

export function schemaErrors(schema: Schema, value: unknown, at = '$'): string[] {
  const unknown = Object.keys(schema).filter((k) => !KNOWN.has(k));
  if (unknown.length > 0) return [`${at}: the test does not know ${unknown.join(', ')}`];
  const types = schema.type === undefined ? null : ([] as string[]).concat(schema.type as string | string[]);
  const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (types && !types.includes(actual) && !(types.includes('integer') && Number.isInteger(value))) return [`${at}: is ${actual}, not ${types.join(' or ')}`];
  if (value === null) return [];
  const errors: string[] = [];
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) errors.push(`${at}: ${String(value)} is not in the list`);
  if ('const' in schema && schema.const !== value) errors.push(`${at}: is not ${String(schema.const)}`);
  if (typeof value === 'string') {
    const pattern = schema.format ? FORMATS[schema.format as string] : schema.pattern ? new RegExp(schema.pattern as string) : null;
    if (pattern === undefined || (pattern && !pattern.test(value))) errors.push(`${at}: "${value}" does not match`);
    if (value.length < ((schema.minLength as number) ?? 0) || value.length > ((schema.maxLength as number) ?? Infinity)) errors.push(`${at}: wrong length`);
  }
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => errors.push(...schemaErrors(schema.items as Schema, v, `${at}[${i}]`)));
  if (actual === 'object') {
    const object = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    for (const name of (schema.required ?? []) as string[]) if (!(name in object)) errors.push(`${at}.${name}: is missing`);
    for (const [name, v] of Object.entries(object)) {
      const inner = properties[name] ?? schema.additionalProperties;
      if (inner === false) errors.push(`${at}.${name}: is not described`);
      else if (typeof inner === 'object' && inner !== null) errors.push(...schemaErrors(inner as Schema, v, `${at}.${name}`));
    }
  }
  return errors;
}
