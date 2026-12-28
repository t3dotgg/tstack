import { extname } from 'node:path';
import type { Violation } from './types.ts';

export interface Heading {
  level: number;
  text: string;
  line: number;
}
export interface Rule {
  id: string;
  keyword: string;
  text: string;
  line: number;
}
export interface RecordBlock {
  text: string;
  line: number; // line of the first content line
}
export interface ParsedDocument {
  frontMatter: { text: string; line: number } | null; // null when it cannot be located
  body: { text: string; line: number } | null;
  headings: Heading[];
  rules: Rule[];
  records: RecordBlock[];
  grammarViolations: Violation[]; // CHK-019
  labelViolations: Violation[]; // CHK-023
}

// The patterns of core/INFORMATION-CONTRACTS.md section 2. schemas/ defines only one of them,
// that of the item id (common.schema.json), which RULE_LINE carries as section 2.4 spells it.
// `[^]` rather than `.`: a U+2028 in a line must not hide a heading or a list item.
const HEADING = /^(#{1,6}) ([^]*)$/;
const DECISION_OPENING = /^(`{3,})patstack-decision *$/;
const FENCE = /^(?:`{3,}|~{3,})/;
const INLINE_CODE = /^(`{3,})(?!`)[^]*?(?<!`)\1(?!`)/; // "```x``` is code" opens no block
const DECISION_PREFIX = /^(?:[\s>]|(?:[-*+]|\d{1,9}[.)]|\[[ xX]\])\s)*/;
const RESEMBLES_DECISION = /(?:^|\s)(?:patstack|[^\s=]*decision)/i;
const LIST_MARKER =
  /^([ \t]*)(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+([^ \t][^]*)|[ \t]*)$/;
const BREAK = /^[ \t]*([-*])(?:[ \t]*\1){2,}[ \t]*$/;
const ATTEMPTED_LABEL =
  // eslint-disable-next-line no-useless-escape -- verbatim from section 2.4 rule 5
  /^(?:\[[ xX]\][ \t]+)?[*_`]*(?:\[(?![ xX]\][ \t])(?![^\]]*\][(\[])|(?:\S+ )?(?:MUST NOT|MUST|SHOULD NOT|SHOULD|MAY|WITHDRAWN)[*_`]*:)/;
const LABEL =
  /\[[^\][]*\][*_`]*(?:\s+[*_`]*)?(?:MUST NOT|MUST|SHOULD NOT|SHOULD|MAY|WITHDRAWN)[*_`]*:/;
const LEADING_LABEL = new RegExp(`^(?:\\[[ xX]\\][ \\t]+)?[*_\`]*${LABEL.source}`);
const RULE_LINE =
  /^\[(?<id>[A-Z][A-Z0-9]{1,9}-[0-9]{3,})\] (?<kw>MUST NOT|MUST|SHOULD NOT|SHOULD|MAY|WITHDRAWN): (?<text>\S.*)$/;

interface Fence {
  marker: string; // the opening run of backticks or tildes
  line: number;
  content: string[] | null; // collected for a decision record only
}
interface Item {
  lines: string[];
  isBreak: boolean; // "- - -" separates items, as "---" does
  line: number;
  afterBlank: boolean;
}

const violation = (assertion: string, message: string, line: number | null): Violation => ({
  assertion,
  message,
  line,
  pointer: null,
});

/** Whether the name is that of a Markdown file, in any letter case. */
export const isMarkdown = (path: string): boolean =>
  ['.md', '.markdown'].includes(extname(path).toLowerCase());

/** The run of backticks or tildes with which the line opens a fenced block, if it opens one. */
const openingRun = (line: string): string | undefined =>
  INLINE_CODE.test(line) ? undefined : FENCE.exec(line)?.[0];

/** Whether the line looks like the opening of a decision block, wherever it stands. */
const resemblesDecision = (line: string): boolean => {
  const rest = line.replace(DECISION_PREFIX, '');
  const run = openingRun(rest);
  return run !== undefined && RESEMBLES_DECISION.test(rest.slice(run.length));
};

const closes = (line: string, marker: string): boolean => {
  const run = line.replace(/ +$/, '');
  return run.length >= marker.length && run === marker.charAt(0).repeat(run.length);
};

/** Splits a Pat Stack Markdown document into its parts, by the extraction grammar. */
export function parseDocument(bytes: Uint8Array): ParsedDocument {
  const result: ParsedDocument = {
    frontMatter: null,
    body: null,
    headings: [],
    rules: [],
    records: [],
    grammarViolations: [],
    labelViolations: [],
  };
  const reject = (assertion: string, message: string, line: number | null): ParsedDocument => {
    result.grammarViolations.push(violation(assertion, message, line));
    return result;
  };

  let source: string;
  try {
    // `ignoreBOM` keeps a byte order mark in the text, so that it can be reported.
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return reject('encoding', 'the file is not valid UTF-8', null);
  }
  if (source.startsWith('\uFEFF')) {
    return reject('byte-order-mark', 'the file starts with a byte order mark', 1);
  }

  const lines = source.split(/\r\n|\r|\n/);
  const end = lines.indexOf('---', 1);
  if (lines[0] !== '---' || end === -1) {
    return reject('front-matter', 'front matter must open and close with a "---" line', 1);
  }
  result.frontMatter = { text: lines.slice(1, end).join('\n'), line: 2 };
  result.body = { text: lines.slice(end + 1).join('\n'), line: end + 2 };
  scanBody(result, lines.slice(end + 1), end + 2);
  return result;
}

function scanBody(result: ParsedDocument, lines: string[], firstLine: number): void {
  let fence: Fence | null = null;
  let item: Item | null = null;
  let inRules = false;

  const endItem = (): void => {
    if (item === null) return;
    const text = item.lines
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .join(' ');
    if (text === '' && !item.isBreak) {
      // Such as "80." at the start of a wrapped line, which cuts the rule above it short.
      result.grammarViolations.push(
        violation('empty-item', 'a list marker that no text follows', item.line),
      );
    }
    if (ATTEMPTED_LABEL.test(text)) {
      const label = RULE_LINE.exec(text)?.groups;
      if (label) {
        const { id, kw, text: rest } = label as { id: string; kw: string; text: string };
        result.rules.push({ id, keyword: kw, text: rest, line: item.line });
      } else {
        result.labelViolations.push(
          violation('rule-label', `malformed rule label: ${text}`, item.line),
        );
      }
    }
    item = null;
  };

  const rejectStrayLabel = (text: string, number: number): void => {
    if (!LABEL.test(text)) return;
    result.labelViolations.push(
      violation('rule-label', `a rule label that does not start a list item: ${text}`, number),
    );
  };

  const readRulesLine = (line: string, number: number): void => {
    const marker = LIST_MARKER.exec(line);
    const text = (marker ? (marker[2] ?? '') : line).trim();
    let first = false; // whether the line holds the first text of an item
    if (marker && (marker[1] === '' || !item || ATTEMPTED_LABEL.test(text))) {
      endItem();
      item = { lines: [text], isBreak: BREAK.test(line), line: number, afterBlank: false };
      first = true;
    } else if (line.trim() === '') {
      if (item) item.afterBlank = true;
      return;
    } else if (item?.afterBlank && !/^[ \t]/.test(line)) {
      endItem();
    } else if (item) {
      first = item.lines.every((previous) => previous === '');
      item.lines.push(line);
      item.afterBlank = false;
    }
    // endItem checks the label that an item starts with: it can be wrapped over several lines.
    rejectStrayLabel(first ? text.replace(LEADING_LABEL, '') : line, number);
  };

  for (const [index, line] of lines.entries()) {
    const number = firstLine + index;
    if (fence) {
      if (!closes(line, fence.marker)) {
        // Either this block was never closed, or its content needs a longer fence around it.
        if (openingRun(line.trimStart())?.startsWith(fence.marker)) {
          result.grammarViolations.push(
            violation(
              'nested-fence',
              `a fence opens inside the block of line ${String(fence.line)}: close that block, or give it a longer fence`,
              number,
            ),
          );
        }
        fence.content?.push(line);
        continue;
      }
      if (fence.content) {
        result.records.push({ text: fence.content.join('\n'), line: fence.line + 1 });
      }
      fence = null;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const [, hashes = '', rest = ''] = heading;
      const level = hashes.length;
      const text = rest.replace(/ +$/, '');
      endItem();
      if (inRules) rejectStrayLabel(rest, number);
      result.headings.push({ level, text, line: number });
      if (level <= 2) inRules = level === 2 && text === 'Rules';
      continue;
    }

    const decision = DECISION_OPENING.exec(line)?.[1];
    if (!decision && resemblesDecision(line)) {
      result.grammarViolations.push(
        violation(
          'decision-fence',
          'a decision block opens with backticks at column 0, directly followed by "patstack-decision" alone',
          number,
        ),
      );
    }
    // A misspelled opening at column 0 is still a block: its closing fence must not open one.
    const opening = decision ?? openingRun(line);
    if (opening) {
      endItem();
      fence = { marker: opening, line: number, content: decision ? [] : null };
      continue;
    }

    if (inRules) readRulesLine(line, number);
  }

  endItem();
  if (fence) {
    result.grammarViolations.push(
      violation('unclosed-fence', 'the fenced block is never closed', fence.line),
    );
  }
}
