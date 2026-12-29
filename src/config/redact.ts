/** Removes configured credentials, and the user part of any URL, from text that will be printed or logged. */
export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const secret of secretsIn(env)) out = out.replaceAll(secret, '[redacted]');
  return out.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, '$1[redacted]@');
}

function secretsIn(env: NodeJS.ProcessEnv): string[] {
  const secrets: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value || !name.startsWith('TENENTIS_')) continue;
    if (/PASSWORD/.test(name)) secrets.push(value);
    if (name === 'TENENTIS_JOB_SIGNING_KEYS') secrets.push(...value.split(','));
    if (name === 'TENENTIS_DEV_TOKENS') secrets.push(...value.split(',').map((entry) => entry.split(':')[0]!));
    if (/_URL$/.test(name)) {
      secrets.push(value);
      const raw = /:\/\/[^:@/]*:([^@]*)@/.exec(value)?.[1];
      if (raw) secrets.push(raw);
      if (raw && URL.canParse(value)) {
        try {
          secrets.push(decodeURIComponent(raw));
        } catch {
          // not percent-encoded: the raw form is already listed
        }
      }
    }
  }
  return secrets.filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
}
