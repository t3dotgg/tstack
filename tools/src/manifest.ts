// The manifest of the skill whose run reports are checked (core/CONFORMANCE.md section 2.4).

import { readFileSync } from 'node:fs';
import { isMapping, type Mapping } from './checks/data.ts';
import { checkManifest } from './checks/manifest.ts';
import { ToolError } from './errors.ts';
import { validateSchema } from './schemas.ts';
import { readYamlFile } from './yaml.ts';

/** Reads the manifest, which has to pass its own checks before a report is judged by it. */
export function loadManifest(path: string): Mapping {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ToolError('usage', `"${path}" cannot be read: ${reason}`);
  }
  const { data, violations } = readYamlFile(bytes);
  const failed = checkManifest(data, violations, validateSchema('skill-manifest', data)).filter(
    (c) => c.status === 'fail',
  );
  if (failed.length || !isMapping(data)) {
    const checks = failed.map((c) => c.check).join(', ');
    throw new ToolError('invalid-manifest', `"${path}" fails ${checks}`);
  }
  return data;
}
