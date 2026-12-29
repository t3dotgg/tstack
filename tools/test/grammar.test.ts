import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument } from '../src/grammar.ts';
import { fixturesDir } from './expectations.ts';

const FRONT = '---\npatstack: contract/0.1\n---\n'; // the body starts on file line 4
const FENCE = '```';
const RECORD = `${FENCE}patstack-decision\nid: REV-009\n${FENCE}`;

const parse = (text: string) => parseDocument(new TextEncoder().encode(text));
const doc = (body: string) => parse(FRONT + body);
const rules = (body: string) => doc(`## Rules\n\n${body}`).rules;
const ids = (body: string) => rules(body).map((rule) => rule.id);
const found = (violations: { assertion: string; line: number | null }[]) =>
  violations.map((v) => [v.assertion, v.line]);

const fixture = (path: string) => parseDocument(readFileSync(join(fixturesDir, path)));
const fixtureNames = (dir: string) => readdirSync(join(fixturesDir, dir)).map((n) => `${dir}/${n}`);
const invalid = (number: string) => {
  const path = fixtureNames('invalid/contract').find((p) => p.includes(`/${number}-`));
  if (path === undefined) throw new Error(`no invalid contract fixture ${number}`);
  return fixture(path);
};

describe('encoding and front matter', () => {
  const nothing = {
    frontMatter: null,
    body: null,
    headings: [],
    rules: [],
    records: [],
    labelViolations: [],
  };
  const rest = '## Rules\n\n- [REV-001] MUST: a\n';

  it('rejects a byte order mark', () => {
    const result = parse(`\uFEFF${FRONT}${rest}`);
    expect(result).toMatchObject(nothing);
    expect(found(result.grammarViolations)).toEqual([['byte-order-mark', 1]]);
  });

  it('rejects invalid UTF-8', () => {
    const result = parseDocument(Uint8Array.of(0x2d, 0x2d, 0x2d, 0x0a, 0xff));
    expect(result).toMatchObject(nothing);
    expect(found(result.grammarViolations)).toEqual([['encoding', null]]);
  });

  it.each([
    ['no front matter', rest],
    ['an unclosed one', `---\na: 1\n${rest}`],
    ['a trailing space on the opening line', `--- \na: 1\n---\n${rest}`],
    ['a trailing space on the closing line', `---\na: 1\n--- \n${rest}`],
    ['an empty file', ''],
  ])('rejects %s', (_, text) => {
    const result = parse(text);
    expect(result).toMatchObject(nothing);
    expect(found(result.grammarViolations)).toEqual([['front-matter', 1]]);
  });

  it('splits the front matter from the body, with file lines', () => {
    expect(parse('---\na: 1\nb: 2\n---\n# T\ntext')).toMatchObject({
      frontMatter: { text: 'a: 1\nb: 2', line: 2 },
      body: { text: '# T\ntext', line: 5 },
      grammarViolations: [],
    });
  });

  it.each(['\r\n', '\r'])('reads %j line endings like LF', (ending) => {
    const text = `${FRONT}## Rules\n\n- [REV-001] MUST: a\n  b\n\n${RECORD}\n`;
    expect(parse(text.replaceAll('\n', ending))).toEqual(parse(text));
  });
});

describe('headings', () => {
  it('reads ATX headings at column 0 with their level, text and line', () => {
    expect(doc('# A  \n## B\n###### C\n####### D\n#E\n # F').headings).toEqual([
      { level: 1, text: 'A', line: 4 },
      { level: 2, text: 'B', line: 5 },
      { level: 6, text: 'C', line: 6 },
    ]);
  });
});

describe('decision blocks', () => {
  it('finds a record and the file line of its first content line', () => {
    const result = doc(`text\n\n${FENCE}patstack-decision  \nid: REV-001\nkind: x\n${FENCE}  \n`);
    expect(result.records).toEqual([{ text: 'id: REV-001\nkind: x', line: 7 }]);
    expect(result.grammarViolations).toEqual([]);
  });

  it('closes a longer fence only on an equal or longer one', () => {
    const result = doc('````patstack-decision\na: |\n  x\n```\n````\n');
    expect(result.records).toEqual([{ text: 'a: |\n  x\n```', line: 5 }]);
    expect(result.grammarViolations).toEqual([]);
  });

  it.each([
    ['indented', `  ${FENCE}patstack-decision\n  id: REV-009\n  ${FENCE}`],
    ['after "- "', `- ${FENCE}patstack-decision\n  id: REV-009\n  ${FENCE}`],
    ['after "1. "', `1. ${FENCE}patstack-decision\n   id: REV-009\n   ${FENCE}`],
    ['after "> "', `> ${FENCE}patstack-decision\n> id: REV-009\n> ${FENCE}`],
    ['after "> - "', `> - ${FENCE}patstack-decision\n>   id: REV-009\n>   ${FENCE}`],
    ['opened with tildes', '~~~patstack-decision\nid: REV-009\n~~~'],
    ['given a space before the info string', `${FENCE} patstack-decision\nid: REV-009\n${FENCE}`],
  ])('rejects a record %s', (_, block) => {
    const result = doc(`${block}\n\n## After\n`);
    expect(found(result.grammarViolations)).toEqual([['decision-fence', 4]]);
    expect(result.records).toEqual([]);
    expect(result.headings.map((h) => h.text)).toEqual(['After']);
  });

  it('does not scan the lines of a malformed block at column 0', () => {
    const result = doc('## Rules\n~~~patstack-decision\n- MUST: x\n## H\n~~~\n- [REV-001] MUST: a');
    expect(result.headings.map((h) => h.text)).toEqual(['Rules']);
    expect(result.labelViolations).toEqual([]);
    expect(result.rules.map((r) => r.id)).toEqual(['REV-001']);
  });

  it('reports a malformed block that is never closed twice', () => {
    expect(found(doc('~~~patstack-decision\nid: x').grammarViolations)).toEqual([
      ['decision-fence', 4],
      ['unclosed-fence', 4],
    ]);
  });

  it.each(['````markdown', '~~~', '````'])('ignores an example inside a %s block', (opening) => {
    const closing = /^[`~]+/.exec(opening)?.[0] ?? '';
    const result = doc(`${opening}\n${RECORD}\n  ${RECORD}\n## Rules\n- MUST: x\n${closing}\n`);
    expect(result).toMatchObject({
      records: [],
      headings: [],
      grammarViolations: [],
      labelViolations: [],
    });
  });

  it.each([`${FENCE}patstack-decision`, `${FENCE}sh`, '~~~'])(
    'rejects an unclosed %s block at its opening line',
    (opening) => {
      const result = doc(`text\n${opening}\n## Rules\n`);
      expect(found(result.grammarViolations)).toEqual([['unclosed-fence', 5]]);
      expect(result.records).toEqual([]);
      expect(result.headings).toEqual([]);
    },
  );

  it.each([
    `${FENCE}Patstack-Decision`,
    `${FENCE}patstack-decision yaml`,
    `${FENCE}yaml patstack-decision`,
    `${FENCE}patstack_decision`,
    `${FENCE}patstack decision`,
    `${FENCE}\u00a0patstack-decision`,
    `${FENCE}patstack-decision\u00a0`,
    '~~~ PATSTACK-DECISION',
    `- ${FENCE}patstack-decision yaml`,
    `- [ ] ${FENCE}patstack-decision`,
    `${FENCE}\u00a0patstack_decision`,
    `${FENCE}pat-stack-decision`,
    `${FENCE}decision`,
    `${FENCE}yaml patstack_decision`,
    `${FENCE}patstack-decison`,
    `-${FENCE}patstack-decision`,
    `${FENCE}patstack-decision title=\`x\``,
  ])('rejects %j, which only resembles a decision block', (opening) => {
    const closing = opening.startsWith('~') ? '~~~' : FENCE;
    const result = doc(`${opening}\nid: REV-009\n${opening.startsWith('-') ? '' : closing}\n`);
    expect(found(result.grammarViolations)).toEqual([['decision-fence', 4]]);
    expect(result.records).toEqual([]);
  });

  it.each([
    'yaml title="patstack.yaml"',
    'yaml title="patstack-decision example"',
    "yaml title='Example decision'",
    'yaml title=decision',
    'sh title="The patstack CLI"',
    'ts src/decision.ts',
    'yaml docs/decisions/0001.yaml',
    'mermaid decision-tree',
  ])('leaves the info string %s alone', (info) => {
    const result = doc(`${FENCE}${info}\nid: x\n${FENCE}`);
    expect(result.grammarViolations).toEqual([]);
  });

  it.each([
    ['a record', `${FENCE}sh\necho hi\n\n${RECORD}`, 7],
    ['rules', `${FENCE}sh\n- [REV-002] MUST: b\n${FENCE}js\nx\n${FENCE}`, 6],
    ['another record', `${FENCE}patstack-decision\nid: REV-001\n${RECORD}`, 6],
    ['anything between tildes', `~~~\na\n~~~~ js\n~~~~`, 6],
    ['rules between indented openings', `  ${FENCE}sh\n${FENCE}\nx\n\n  ${FENCE}sh\n${FENCE}`, 8],
    ['rules between indented closings', `${FENCE}\nx\n ${FENCE}\n\nx\n${FENCE}`, 6],
    ['rules between openings in a list', `- ${FENCE}sh\n${FENCE}\nx\n\n- ${FENCE}sh\n${FENCE}`, 8],
    ['rules between openings in a quote', `> ${FENCE}sh\n${FENCE}\nx\n\n> ${FENCE}sh\n${FENCE}`, 8],
    ['what follows a closing fence with a tab', `${FENCE}sh\na\n${FENCE}\t\nb\n${FENCE}`, 6],
  ])('rejects an unclosed block that swallows %s', (_, body, line) => {
    expect(found(doc(body).grammarViolations)).toEqual([['nested-fence', line]]);
  });

  it.each([
    ['a longer fence', `${FENCE}\`\n${FENCE}js\nx\n${FENCE}\n${FENCE}\``],
    ['the other character', `~~~\n${FENCE}js\nx\n${FENCE}\n~~~`],
  ])('allows a fenced example inside %s', (_, body) => {
    expect(doc(`${body}\n${RECORD}`)).toMatchObject({
      grammarViolations: [],
      records: [{ text: 'id: REV-009' }],
    });
  });

  it.each(['x', 'patstack-decision'])('reads ```%s``` at column 0 as inline code', (code) => {
    const result = doc(`${FENCE}${code}${FENCE} is code.\n\n${RECORD}`);
    expect(result).toMatchObject({ grammarViolations: [], records: [{ text: 'id: REV-009' }] });
  });

  it('opens a block with backticks in its info string, unless they close inline code', () => {
    const block = `${FENCE}sh title=\`test\`\nx\n${FENCE}`;
    expect(ids(`${block}\n- [REV-002] MUST: b\n\n${block}`)).toEqual(['REV-002']);
    expect(ids(`${FENCE}sh x${FENCE}\`\ny\n${FENCE}\n- [REV-002] MUST: b`)).toEqual(['REV-002']);
  });

  it('does not scan the content of a record', () => {
    const result = doc(`## Rules\n${FENCE}patstack-decision\nwaives:\n- REV-001\n## x\n${FENCE}`);
    expect(result).toMatchObject({ rules: [], labelViolations: [] });
    expect(result.headings).toHaveLength(1);
    expect(result.records).toHaveLength(1);
  });
});

describe('rule lines', () => {
  it('reads id, keyword, text and line', () => {
    expect(rules('- [REV-001] MUST NOT: Secrets appear in logs.')).toEqual([
      { id: 'REV-001', keyword: 'MUST NOT', text: 'Secrets appear in logs.', line: 6 },
    ]);
  });

  it('treats all list markers alike', () => {
    const body = ['-', '*', '+', '1.', '2)']
      .map((marker, i) => `${marker} [REV-00${String(i + 1)}] MAY: x`)
      .join('\n');
    expect(ids(body)).toEqual(['REV-001', 'REV-002', 'REV-003', 'REV-004', 'REV-005']);
  });

  it.each([
    ['indented', '- [REV-001] MUST: a\n  b'],
    ['lazy', '- [REV-001] MUST: a\nb'],
    ['after a blank line', '- [REV-001] MUST: a\n\n  b'],
    ['lazy after an indented paragraph', '- [REV-001] MUST: a\n\n  b\nc'],
  ])('joins a wrapped rule (%s)', (_, body) => {
    expect(rules(body)[0]?.text).toBe(body.endsWith('c') ? 'a b c' : 'a b');
  });

  it.each([
    ['an unindented paragraph after a blank line', '- [REV-001] MUST: a\n\nb'],
    ['a heading', '- [REV-001] MUST: a\n### Sub\nb'],
    ['a fence at column 0', `- [REV-001] MUST: a\n${FENCE}\n${FENCE}\nb`],
    ['a record', `- [REV-001] MUST: a\n${RECORD}\nb`],
    ['the next item', '- [REV-001] MUST: a\n- b'],
  ])('ends a rule at %s', (_, body) => {
    expect(rules(body).map((rule) => rule.text)).toEqual(['a']);
  });

  it('reads the rules of the nested markers fixture', () => {
    const result = fixture('valid/contract/015-nested-markers.md');
    expect(result.rules.map((rule) => rule.id)).toEqual(['REV-001', 'REV-002', 'REV-003']);
    expect(result.records).toEqual([]);
  });

  it('gives nested labels their own rules and joins plain nested bullets', () => {
    const result = fixture('valid/contract/013-nested-rules.md');
    expect(result.rules.map((rule) => rule.id)).toEqual(['REV-001', 'REV-002', 'REV-003']);
    expect(result.rules[1]?.text).toBe(
      'Every public API change includes regression tests for: - the changed behaviour; - its error paths.',
    );
  });

  it.each([
    '- Prefer x.',
    '- [link](u)',
    '- [link][ref]',
    '- [ ] todo',
    '- [x] done',
    '- [ ]',
    '- [X]  ',
    '- [ ]\n- Prefer x.',
    '- Tests MUST be fast.',
    'MUST: a paragraph is explanatory.',
  ])('reads %j as guidance', (body) => {
    const result = doc(`## Rules\n\n${body}`);
    expect(result).toMatchObject({ rules: [], labelViolations: [] });
  });

  it.each([
    '- [REV-002] MUTS: x',
    '- MUST: x',
    '- **[REV-002]** MUST: x',
    '- [REV-1] MUST: x',
    '- [ ] [REV-002] MUST: x',
    '- [ ]\n  [REV-002] MUST: x',
    '- [ ]\n  MUST: x',
    '- Tests\n  MUST: x',
    '- Prefer x.\n  - MUST: y',
  ])('rejects the label of %j', (body) => {
    const result = doc(`## Rules\n\n${body}`);
    expect(result.labelViolations).toHaveLength(1);
    expect(result.labelViolations[0]?.assertion).toBe('rule-label');
    expect(result.rules).toEqual([]);
  });

  it.each([
    ['on the line below its marker', '- [REV-001] MUST: a\n-\n  [REV-002] MUST: b'],
    ['below a marker with trailing spaces', '- [REV-001] MUST: a\n*  \n\n  [REV-002] MUST: b'],
    ['nested in an empty checkbox', '- [REV-001] MUST: a\n- [ ]\n  - [REV-002] MUST: b'],
    ['after two markers', '- [REV-001] MUST: a\n- - [REV-002] MUST: b'],
    ['after two indented markers', '- [REV-001] MUST: a\n  1. * [REV-002] MUST: b'],
    ['after two markers on two lines', '- [REV-001] MUST: a\n\n1.\n   - [REV-002] MUST: b'],
  ])('reads a rule %s', (_, body) => {
    expect(rules(body).map((rule) => [rule.id, rule.text])).toEqual([
      ['REV-001', 'a'],
      ['REV-002', 'b'],
    ]);
  });

  it.each(['-\n  MUST: x', '- - MUST: x', '-\n  [REV-002] MUTS: x', '- * [REV-002] MUTS: x'])(
    'rejects the bad label of %j',
    (body) => {
      expect(found(doc(`## Rules\n${body}`).labelViolations)).toEqual([['rule-label', 5]]);
    },
  );

  it.each([
    ['in a wrapped line', '- [REV-001] MUST: a\n  [REV-002] MUST: b', 1],
    ['below an indented marker', '- [REV-001] MUST: a\n  -\n    [REV-002] MUST: b', 1],
    ['in a paragraph', 'Text.\n**[REV-002]** MUST NOT: b', 1],
    ['in a paragraph after an empty item', '- - -\n\n[REV-002] MUST: b', 3],
    ['in a quote', 'Text.\n\n> - [REV-002] SHOULD: b', 3],
    ['in a quote inside an item', 'Text.\n- > [REV-002] MAY: b', 2],
    ['in a heading', 'Text.\n### [REV-002] MUST: b', 2],
    ['after a task box', 'Text.\n- [ ] - [REV-002] MUST: b', 2],
    ['with a malformed id', '[REV-2] MUST: b', 1],
    ['with a no-break space after its id', '[REV-002]\u00a0MUST: b', 1],
    ['after a number', '- [REV-001] MUST: a\n  2. > [REV-002] WITHDRAWN: b', 1],
    ['after a marker without a space', '- [REV-001] MUST: a\n-[REV-002] MUST: b', 1],
    ['after a marker and a no-break space', '- [REV-001] MUST: a\n-\u00a0[REV-002] MUST: b', 1],
    ['after another bullet', '- [REV-001] MUST: a\n\u2022 [REV-002] MUST: b', 1],
    ['after other text', 'Text.\n- **Security:** [REV-002] MUST: b', 2],
    ['after another rule', 'Text.\n- [REV-001] MUST: a [REV-002] MUST: b', 2],
    ['wrapped after its id', '- **Security:** see [REV-002]\n  MUST: b', 1],
    ['wrapped after its id in a paragraph', 'Text.\n\nSee [REV-002]\nMUST: b', 3],
    ['in a table', '| [REV-002] MUST: b |', 1],
    ['in the heading that ends the section', 'Text.\n## [REV-002] MUST: b', 2],
  ])('rejects a label that starts no item, %s', (_, body, line) => {
    const result = doc(`## Rules\n${body}`);
    expect(found(result.labelViolations)).toEqual([['rule-label', 4 + line]]);
    expect(result.rules.map((rule) => rule.id)).not.toContain('REV-002');
  });

  it.each([
    ['in another section', '## Rules\n\n## Decisions\n- [REV-002] MUST: b', 4],
    ['before the first heading', '- [REV-002] MUST: b\n\n## Rules', 1],
    ['under a heading that only resembles it', '## Rules (current)\n- [REV-002] MUST: b', 2],
    ['at another heading level', '# Rules\n- [REV-002] MUST: b', 2],
    ['with a malformed id', '## Notes\n- [REV-2] MUST: b', 2],
    ['with emphasis', '## Notes\n- **[REV-002]** MUST: b', 2],
    ['in a paragraph', '## Notes\nText.\n\n[REV-002] SHOULD: b', 4],
    ['wrapped after its id', '## Notes\n- [REV-002]\n  MUST: b', 2],
    ['on the line below its marker', '## Notes\n-\n  [REV-002] MUST: b', 2],
    ['in a heading', '## Notes\n### [REV-002] MUST: b', 2],
    ['in the heading of its section', '## [REV-002] MUST: b', 1],
  ])('rejects a rule label outside "## Rules", %s', (_, body, line) => {
    const result = doc(body);
    expect(found(result.labelViolations)).toEqual([['rule-label', 3 + line]]);
    expect(result.labelViolations[0]?.message).toContain('outside "## Rules"');
    expect(result.rules).toEqual([]);
  });

  it.each([
    ['a citation', 'Rule [REV-002] MUST hold, see [REV-001] and its exceptions.'],
    ['a keyword without an id', '- MUST: x\n- [REV-002] MUTS: x'],
    ['an example in a fenced block', '```\n- [REV-002] MUST: b\n```'],
    ['a number alone on a line', '- Ends at\n  80.\n-\n- Next'],
  ])('accepts outside "## Rules" %s', (_, body) => {
    expect(doc(`## Notes\n${body}`)).toMatchObject({
      rules: [],
      labelViolations: [],
      grammarViolations: [],
    });
  });

  it.each([
    ['ends a rule', '- [REV-001] MUST: Keep coverage above\n80.', 2],
    ['interrupts a rule', '- [REV-001] MUST: Keep coverage above\n80.\nIn every package.', 2],
    ['is followed by another item', '-\n- [REV-001] MUST: a', 1],
    ['is followed by a paragraph', '-\n\nText.', 1],
    ['is followed by another marker', '- a\n\n- -', 3],
  ])('rejects a lone marker that %s', (_, body, line) => {
    const result = doc(`## Rules\n${body}`);
    expect(found(result.grammarViolations)).toEqual([['lone-marker', 4 + line]]);
  });

  it.each(['-\n  Prefer x.', '- a\n\n-\n  Prefer x.', '- a\n- - -\n  Prefer x.'])(
    'accepts the text of %j below its marker',
    (body) => {
      expect(doc(`## Rules\n${body}`).grammarViolations).toEqual([]);
    },
  );

  it.each(['- - -', '* * *', ' -  -  - - '])('accepts %j as a break between items', (line) => {
    const result = doc(`## Rules\n- [REV-001] MUST: a\n${line}\n- [REV-002] MUST: b`);
    expect(result.grammarViolations).toEqual([]);
    expect(result.rules.map((rule) => rule.id)).toEqual(['REV-001', 'REV-002']);
  });

  it('starts an indented item when no item is open', () => {
    expect(ids('  -\n    [REV-001] MUST: a')).toEqual(['REV-001']);
  });

  it('reads a rule wrapped right after its id', () => {
    expect(rules('- [REV-001]\n  MUST: a').map((rule) => rule.text)).toEqual(['a']);
  });

  it('allows a wrapped line that only cites a rule', () => {
    const body =
      '- [REV-001] MUST: Follow the order of\n  [REV-002] and\n  5.\n- [REV-002] MUST: b';
    const result = doc(`## Rules\n${body}`);
    expect(result.labelViolations).toEqual([]);
    expect(result.rules[0]?.text).toBe('Follow the order of [REV-002] and 5.');
  });

  it('does not lose an item that holds a Unicode line separator', () => {
    const result = doc('## Rules\n- [REV-001] MUST: a\u2028b');
    expect(found(result.labelViolations)).toEqual([['rule-label', 5]]);
  });

  it('reads an item whose text starts with a non-breaking space', () => {
    expect(ids('- \u00a0[REV-001] MUST: a')).toEqual(['REV-001']);
  });

  it('rejects a bad label after a non-breaking space', () => {
    const result = doc('## Rules\n- \u00a0[REV-002] MUTS: b');
    expect(found(result.labelViolations)).toEqual([['rule-label', 5]]);
  });

  it('does not merge an item starting with a non-breaking space into the rule above', () => {
    const body = '- [REV-001] MUST: a\n- \u00a0[REV-002] MUST: b';
    expect(rules(body).map((rule) => [rule.id, rule.text])).toEqual([
      ['REV-001', 'a'],
      ['REV-002', 'b'],
    ]);
  });

  it('reports a bad label at the line of its item', () => {
    const result = doc('## Rules\n\n- ok\n- MUST: x\n  y\n');
    expect(found(result.labelViolations)).toEqual([['rule-label', 7]]);
  });

  it('reads a second "## Rules" section', () => {
    const body = '- [REV-001] MUST: a\n## Other\n- b\n## Rules\n- [REV-003] MUST: c';
    expect(ids(body)).toEqual(['REV-001', 'REV-003']);
  });

  it('keeps reading rules after a "### Sub" heading', () => {
    expect(ids('### Sub\n- [REV-001] MUST: a')).toEqual(['REV-001']);
  });
});

describe('fixtures', () => {
  it.each([...fixtureNames('valid/contract'), ...fixtureNames('valid/baseline')])(
    'finds nothing wrong in %s',
    (path) => {
      expect(fixture(path)).toMatchObject({ grammarViolations: [], labelViolations: [] });
    },
  );

  it.each(['001', '012', '013', '014', '015', '016', '026', '027', '031'])(
    'rejects the grammar of %s',
    (number) => {
      expect(invalid(number).grammarViolations).not.toEqual([]);
    },
  );

  it.each(['009', '024', '025', '029', '030'])('rejects a label of %s', (number) => {
    expect(invalid(number).labelViolations).not.toEqual([]);
  });
});
