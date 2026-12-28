import { isAlias, isMap, isNode, isScalar, LineCounter, parseDocument, Scalar, visit } from 'yaml';
import type { Violation } from './types.ts';

export interface YamlResult {
  data: unknown;
  violations: Violation[];
}

/**
 * Reads the Pat Stack YAML subset (core/README.md). `firstLine` is the file line of the text's
 * first line. `data` is the best available reading even when there are violations, or `null`.
 */
export function readYaml(text: string, firstLine = 1): YamlResult {
  const lineCounter = new LineCounter();
  // No `stringKeys`: it would silently turn the key `1` into "1".
  const doc = parseDocument(text, {
    version: '1.2',
    schema: 'core',
    uniqueKeys: true,
    merge: false,
    lineCounter,
    logLevel: 'error',
    prettyErrors: false,
  });

  const violations: Violation[] = [];
  const report = (assertion: string, message: string, offset = 0): void => {
    const line = firstLine + Math.max(lineCounter.linePos(offset).line - 1, 0);
    violations.push({ assertion, message, line, pointer: null });
  };
  const offsetOf = (node: unknown): number | undefined =>
    isNode(node) ? node.range?.[0] : undefined;

  for (const { code, message, pos } of doc.errors) {
    // The library's message for this one is advice to its caller, not to the file's author.
    const text =
      code === 'MULTIPLE_DOCS'
        ? 'there is more than one YAML document here; only one is allowed'
        : message;
    report('yaml-syntax', text, pos[0]);
  }
  if (!isMap(doc.contents)) {
    report('yaml-mapping', 'the document must be a mapping', offsetOf(doc.contents));
  }

  visit(doc, {
    Node(_, node) {
      if (isAlias(node)) {
        report('yaml-alias', `aliases are not allowed (*${node.source})`, offsetOf(node));
        return;
      }
      if (node.anchor !== undefined) {
        report('yaml-anchor', `anchors are not allowed (&${node.anchor})`, offsetOf(node));
      }
      if (node.tag !== undefined) {
        report('yaml-tag', `tags are not allowed (${node.tag})`, offsetOf(node));
      }
    },
    Pair(_, { key }) {
      if (isScalar(key) && key.value === '<<' && key.type === Scalar.PLAIN) {
        report('yaml-merge-key', 'merge keys are not allowed', offsetOf(key));
      } else if (!isScalar(key) || typeof key.value !== 'string') {
        report('yaml-key', 'mapping keys must be strings', offsetOf(key));
      }
    },
  });

  let data: unknown;
  try {
    data = doc.toJS();
    JSON.stringify(data); // throws on a self-referencing alias, which no caller could walk
  } catch {
    data = null; // an unresolved, self-referencing or excessively expanding alias
  }
  return { data, violations };
}
