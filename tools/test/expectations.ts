import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** One entry of EXPECTATIONS.json (core/CONFORMANCE.md section 3.3). */
export interface Expectation {
  path: string; // relative to `fixturesDir`
  schema: string;
  context: string | null;
  schema_valid: boolean;
  failed_checks: string[];
  evaluation_date: string;
  expected_error?: { pointer: string; keyword: string }; // never asserted
}

export const fixturesDir = resolve(import.meta.dirname, '../../schemas/fixtures');

export const expectations = JSON.parse(
  readFileSync(join(fixturesDir, 'EXPECTATIONS.json'), 'utf8'),
) as Expectation[];
