import { describe, expect, it } from 'vitest';
import { readYaml } from '../src/yaml.ts';

const rejects = (text: string) => readYaml(text).violations.map((v) => v.assertion);

describe('readYaml', () => {
  it('reads YAML 1.2 core-schema values', () => {
    expect(readYaml('a: 2026-11-20\nb: no\nc: 1.0\nd: ~')).toEqual({
      data: { a: '2026-11-20', b: 'no', c: 1, d: null },
      violations: [],
    });
  });

  it.each([
    ['a: 1\na: 2', 'yaml-syntax'],
    ['a: &x 1', 'yaml-anchor'],
    ['a: &x 1\nb: *x', 'yaml-alias'],
    ['a: !!str 1', 'yaml-tag'],
    ['a: !foo 1', 'yaml-tag'],
    ['<<: {a: 1}', 'yaml-merge-key'],
    ['1: a', 'yaml-key'],
    ['~: a', 'yaml-key'],
    ['? [a]\n: b', 'yaml-key'],
    ['a: 1\n---\nb: 2', 'yaml-syntax'],
    ['a:\n\t- b', 'yaml-syntax'],
  ])('rejects %j', (text, assertion) => {
    expect(rejects(text)).toContain(assertion);
  });

  it.each(['', '- a', 'text'])('rejects %j because it is not a mapping', (text) => {
    expect(rejects(text)).toEqual(['yaml-mapping']);
  });

  it('allows a quoted "<<" key, which is an ordinary string', () => {
    expect(readYaml('"<<": a')).toEqual({ data: { '<<': 'a' }, violations: [] });
  });

  it('keeps the data of a document with an anchor, for finding its schema tag', () => {
    expect(readYaml('patstack: contract/0.1\na: &x 1').data).toMatchObject({
      patstack: 'contract/0.1',
    });
  });

  it('gives null data instead of throwing when aliases expand too far', () => {
    const bomb = [
      'a: &a [x, x, x, x, x, x, x, x, x, x]',
      'b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]',
      'c: [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]',
    ].join('\n');
    const result = readYaml(bomb);
    expect(result.data).toBeNull();
    expect(result.violations.map((v) => v.assertion)).toContain('yaml-alias');
  });

  it('gives null data for a self-referencing alias, which no caller could walk', () => {
    expect(readYaml('a: &x {b: *x}').data).toBeNull();
  });

  it('reports file lines', () => {
    expect(readYaml('a: 1\nb: &x 2', 10).violations[0]?.line).toBe(11);
    expect(readYaml('a: 1\na: 2', 10).violations[0]?.line).toBe(11);
  });
});
