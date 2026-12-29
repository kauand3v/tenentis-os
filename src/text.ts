/**
 * PostgreSQL cannot store a NUL character or half of a surrogate pair, neither
 * in text nor in jsonb. JSON allows both, so they have to be refused before
 * they reach the database, where they would look like a server error.
 */
const UNSTORABLE = /[\u0000\uD800-\uDFFF]/u;

/** True when any string inside `value`, keys included, cannot be stored. Not recursive: input depth is the client's choice. */
export function hasUnstorableText(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const v = pending.pop();
    if (typeof v === 'string') {
      if (UNSTORABLE.test(v)) return true;
    } else if (typeof v === 'object' && v !== null) {
      if (Array.isArray(v)) for (const item of v) pending.push(item);
      else for (const [key, item] of Object.entries(v)) pending.push(key, item);
    }
  }
  return false;
}

export const UNSTORABLE_TEXT = 'text must not contain NUL characters or broken Unicode';
