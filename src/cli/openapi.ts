/**
 * pnpm openapi
 *
 * Writes docs/openapi.json from the routes. Needs no database.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { bundledRoutes, openApiDocument } from '../http/openapi.ts';

const root = new URL('../../', import.meta.url);
const { version } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as { version: string };
writeFileSync(new URL('docs/openapi.json', root), `${JSON.stringify(openApiDocument(bundledRoutes, version), null, 2)}\n`);
console.log('wrote docs/openapi.json');
