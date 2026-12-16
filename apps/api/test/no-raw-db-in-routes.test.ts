/**
 * The rule that keeps tenant isolation honest: a route never touches the
 * database. It calls a repository or a service, and those go through
 * WorkspaceScope, which refuses a query that does not filter on the workspace.
 *
 * This test fails if a route file grows a raw query, a SQL string or a
 * WorkspaceScope of its own.
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const routesDir = path.resolve(here, '../src/routes');

const FORBIDDEN: { pattern: RegExp; why: string }[] = [
  { pattern: /\.query\s*\(/, why: 'raw database query' },
  { pattern: /\b(SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i, why: 'SQL in a route' },
  { pattern: /new\s+WorkspaceScope\s*\(/, why: 'a scoped query built in a route' },
  { pattern: /from\s+['"]pg['"]/, why: 'a direct pg import' },
];

describe('routes never talk to the database directly', () => {
  const files = readdirSync(routesDir).filter((file) => file.endsWith('.ts'));
  expect(files.length).toBeGreaterThan(0);

  for (const file of files) {
    it(`${file} uses repositories and services only`, () => {
      const source = readFileSync(path.join(routesDir, file), 'utf8');
      const offenders = FORBIDDEN.filter((rule) => rule.pattern.test(source)).map((rule) => rule.why);
      expect(offenders).toEqual([]);
    });
  }
});
