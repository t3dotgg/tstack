// What a run asked, wrote and relied on, as its report tells it (core/CONFORMANCE.md section 2.4).

import { hasForm } from '../schemas.ts';
import type { Violation } from '../types.ts';
import {
  duplicates,
  entries,
  field,
  isMapping,
  list,
  text,
  violation,
  type Entry,
  type Mapping,
  type Text,
} from './data.ts';
import { answerOf, approvalOf, idsOf, isApproved, questionsOf, stagesOf } from './report-data.ts';

const PROVISIONAL = 'patstack.provisional';

const isDecision = ({ value }: Entry): boolean => value['kind'] === 'decision';
const isAsking = (question: Entry): boolean =>
  isDecision(question) || question.value['kind'] === 'information';

const writesOf = (report: Mapping): Entry[] => entries(report['writes'], '/writes');

/** The items a write holds, as item references. */
const writtenBy = ({ value, pointer }: Entry): Text[] =>
  list(value['items']).map((item, index) => ({
    value: `${String(value['path'])}#${String(item)}`,
    pointer: `${pointer}/items/${String(index)}`,
  }));

/** CHK-042, invariant I3. */
export function checkResolvedTopics(report: Mapping): Violation[] {
  const questions = questionsOf(report);
  const resolved = entries(report['resolved'], '/resolved').map((r) => r.value);
  // An answer that was written becomes the item that resolves its topic.
  const isWrittenLater = (item: string, asked: number): boolean =>
    writesOf(report).some((write) => {
      const approval = approvalOf(report, write);
      return (
        approval !== undefined &&
        questions.findIndex((q) => q.pointer === approval.pointer) > asked &&
        writtenBy(write).some((w) => w.value === item)
      );
    });

  return questions.flatMap((question, asked) => {
    const { topic, reason, reopens } = question.value;
    if (!isAsking(question) || typeof topic !== 'string') return [];
    const item = resolved
      .filter((r) => r['topic'] === topic && hasForm('item-ref', r['source']))
      .map((r) => String(r['source']))
      .find(
        (source) =>
          !(reason === 'reopened' && reopens === source) && !isWrittenLater(source, asked),
      );
    return item === undefined
      ? []
      : [
          violation(
            'resolved-topic',
            `${question.pointer}/topic`,
            `${item} already resolves "${topic}"`,
          ),
        ];
  });
}

function checkOptions({ value, pointer }: Entry): Violation[] {
  const { options, recommended, rationale } = value;
  const found: Violation[] = [];
  const count = list(options).length;
  if ((options === undefined || Array.isArray(options)) && (count < 2 || count > 5)) {
    const message = `a decision question has 2 to 5 options, not ${String(count)}`;
    found.push(violation('option-count', `${pointer}/options`, message));
  }
  const ids = entries(options, `${pointer}/options`).flatMap((o) => field(o, 'id'));
  found.push(...duplicates('duplicate-option', ids));
  if (!ids.some((id) => id.value === recommended)) {
    const message = 'the recommended option is not one of the options';
    found.push(violation('recommended', `${pointer}/recommended`, message));
  }
  if (rationale === undefined || (typeof rationale === 'string' && !rationale.trim())) {
    const message = 'a decision question gives the reason for its recommendation';
    found.push(violation('rationale', `${pointer}/rationale`, message));
  }
  return found;
}

function checkOffer({ value, pointer }: Entry): Violation[] {
  const { topic, persistence_offer: offer } = value;
  if (typeof topic !== 'string') return [];
  const at = `${pointer}/persistence_offer`;
  const isTemporary = /^(task|patstack)\./.test(topic);
  if (isTemporary !== (offer === undefined)) {
    const message = isTemporary
      ? `an answer on "${topic}" is never kept, so nothing offers to keep it`
      : `a question on "${topic}" offers to keep its answer`;
    return [violation('persistence-offer', at, message)];
  }
  return isMapping(offer) && !list(offer['scopes']).includes(offer['recommended'])
    ? [
        violation(
          'recommended-scope',
          `${at}/recommended`,
          'the recommended scope is not one of the scopes',
        ),
      ]
    : [];
}

/** Conflict and drift questions, and only those, have the topic of their finding (PS-INT-050). */
function checkFindingTopic({ value, pointer }: Entry, findings: Entry[]): Violation[] {
  const { topic, reason } = value;
  if (typeof topic !== 'string' || topic === PROVISIONAL) return [];
  const [, kind, id = ''] = /^task\.(conflict|drift)\.(f-\d+)$/.exec(topic) ?? [];
  const finding = findings.find((f) => f.value['id'] === id.toUpperCase());
  const at = (message: string) => [violation('finding-topic', `${pointer}/topic`, message)];
  if (reason === 'conflict' || reason === 'drift') {
    return kind === reason && finding?.value['kind'] === reason
      ? []
      : at(`must be "task.${reason}." and the id of a ${reason} finding of this report`);
  }
  return kind === undefined ? [] : at(`only a question asked for a ${kind} has this topic`);
}

/** CHK-043, invariant I4. */
export function checkQuestions(report: Mapping): Violation[] {
  const findings = entries(report['findings'], '/findings');
  return questionsOf(report)
    .filter(isAsking)
    .flatMap((question) => [
      ...(isDecision(question) ? checkOptions(question) : []),
      ...checkOffer(question),
      ...checkFindingTopic(question, findings),
    ]);
}

/** The stages in which a question may be asked (PS-SKL-006). `null`: the schema's problem. */
function stagesFor(question: Entry): string[] | null {
  if (isAsking(question)) return ['resolve', 'validate'];
  const { kind, target } = question.value;
  if (kind !== 'approval') return null;
  if (Array.isArray(target)) return ['execute', 'validate'];
  if (typeof target !== 'string') return null;
  return [target.startsWith('effects:') ? 'execute' : 'persist'];
}

/** CHK-044, invariant I5. */
export function checkQuestionStages(report: Mapping): Violation[] {
  let provisional = 0;
  return questionsOf(report).flatMap((question) => {
    const { value, pointer } = question;
    const { stage, topic } = value;
    if (typeof stage !== 'string') return [];
    if (isDecision(question) && topic === PROVISIONAL) {
      provisional += 1;
      return stage === 'discover' && provisional === 1
        ? []
        : [
            violation(
              'provisional-question',
              `${pointer}/topic`,
              'this question is asked once, in "discover"',
            ),
          ];
    }
    const allowed = stagesFor(question);
    if (!allowed || allowed.includes(stage)) return [];
    const message = `this question is asked in ${allowed.map((s) => `"${s}"`).join(' or ')}`;
    return [violation('question-stage', `${pointer}/stage`, message)];
  });
}

/** The scope that a path is in, among those a run may write. */
function writableScope(path: string): string | null {
  if (path.startsWith('repo:')) return 'repository';
  return path.startsWith('user:') ? 'user' : null;
}

/** CHK-045, invariant I6. */
export function checkWrites(report: Mapping): Violation[] {
  const hasPersisted = stagesOf(report).some(
    ({ value }) => value['stage'] === 'persist' && value['status'] !== 'skipped',
  );
  return writesOf(report).flatMap((write) => {
    const { value, pointer } = write;
    const { path, scope } = value;
    const found: Violation[] = [];
    if (typeof path === 'string' && typeof scope === 'string' && scope !== writableScope(path)) {
      const message = `a run cannot write "${path}" at the scope "${scope}"`;
      found.push(violation('write-scope', `${pointer}/scope`, message));
    }
    if (!hasPersisted) {
      found.push(violation('write-stage', pointer, 'no "persist" entry ran'));
    }
    const approval = approvalOf(report, write);
    const isAuthorized =
      approval !== undefined &&
      isApproved(approval) &&
      approval.value['stage'] === 'persist' &&
      approval.value['target'] === path;
    if (!isAuthorized) {
      const message = 'no question in "persist" shows that a human approved a write of this file';
      found.push(violation('write-approval', `${pointer}/approval`, message));
    }
    const excluded = approval ? list(answerOf(approval)['excluded']) : [];
    for (const [index, item] of list(value['items']).entries()) {
      if (!excluded.includes(item)) continue;
      const message = `the operator excluded "${String(item)}"`;
      found.push(violation('excluded-item', `${pointer}/items/${String(index)}`, message));
    }
    return found;
  });
}

/** CHK-046, invariant I7. */
export function checkTaskAnswers(report: Mapping): Violation[] {
  const resolved = entries(report['resolved'], '/resolved').map((r) => r.value);
  /** Whether the topic was answered, and no answer on it was to be kept. */
  const isTaskOnly = (topic: string): boolean => {
    const answers = questionsOf(report)
      .filter((q) => isAsking(q) && q.value['topic'] === topic)
      .map(answerOf)
      .filter(({ source }) => source === 'human' || source === 'assumed');
    const isKept = ({ scope }: Mapping) => scope !== undefined && scope !== 'task';
    return answers.length > 0 && !answers.some(isKept);
  };
  return writesOf(report)
    .flatMap(writtenBy)
    .flatMap(({ value: item, pointer }) =>
      resolved
        .filter((r) => r['source'] === item)
        .flatMap((r) => text(r['topic'], pointer))
        .flatMap(({ value: topic }) => {
          if (topic.startsWith('task.')) {
            const message = `"${topic}" concerns this task only and is never written`;
            return [violation('task-topic-written', pointer, message)];
          }
          return isTaskOnly(topic)
            ? [
                violation(
                  'task-answer-written',
                  pointer,
                  `the answer on "${topic}" was for this task only`,
                ),
              ]
            : [];
        }),
    );
}

const isPathToken = (value: string): boolean =>
  ['path-token', 'item-ref', 'task-token', 'proposal-item-ref'].some((form) =>
    hasForm(form, value),
  );

/** Whether the operator, or an assumption, accepted a proposal for this task (PS-BST-009). */
const isAcceptedProposal = (report: Mapping, id: string): boolean =>
  entries(report['proposals'], '/proposals')
    .filter((p) => p.value['id'] === id && p.value['target'] !== undefined)
    .some((p) =>
      questionsOf(report).some((q) => {
        const { source, selected } = answerOf(q);
        return (
          q.value['kind'] === 'approval' &&
          q.value['target'] === p.value['target'] &&
          (source === 'assumed' || (source === 'human' && selected === 'task-only'))
        );
      }),
    );

function checkReference({ value, pointer }: Text, report: Mapping): Violation[] {
  if (hasForm('proposal-item-ref', value)) {
    const id = value.slice('task:'.length, value.indexOf('#'));
    const message = `"${id}" is not a proposal that was accepted for this task`;
    return isAcceptedProposal(report, id) ? [] : [violation('proposal', pointer, message)];
  }
  if (hasForm('task-token', value)) {
    const id = value.slice('task:'.length);
    const exists = id.startsWith('I')
      ? idsOf(entries(report['instructions'], '/instructions')).has(id)
      : questionsOf(report).some(
          (q) =>
            q.value['id'] === id && ['human', 'assumed'].includes(String(answerOf(q)['source'])),
        );
    const message = `"${id}" is not an instruction or an answered question of this report`;
    return exists ? [] : [violation('task-token', pointer, message)];
  }
  if (hasForm('item-ref', value)) {
    const path = value.slice(0, value.indexOf('#'));
    const isUsable = entries(report['sources'], '/sources').some(
      (s) =>
        s.value['path'] === path && s.value['valid'] === true && s.value['trust'] !== 'untrusted',
    );
    const message = `"${path}" is not a valid source of this report that can be trusted`;
    return isUsable ? [] : [violation('source', pointer, message)];
  }
  return []; // not a reference: reported as a path
}

/** CHK-050, invariant I11 and PS-RPT-004. */
export function checkSources(report: Mapping): Violation[] {
  const references = [
    ...entries(report['resolved'], '/resolved').flatMap((r) => field(r, 'source')),
    ...entries(report['overridden'], '/overridden').flatMap((o) => [
      ...field(o, 'item'),
      ...field(o, 'by'),
    ]),
  ];
  const paths = [
    ...references,
    ...entries(report['sources'], '/sources').flatMap((s) => field(s, 'path')),
    ...writesOf(report).flatMap((w) => field(w, 'path')),
    ...entries(report['proposals'], '/proposals').flatMap((p) => field(p, 'target')),
    ...entries(report['verification'], '/verification').flatMap((v) => field(v, 'source')),
    ...questionsOf(report).flatMap((q) => [
      ...field(q, 'reopens'),
      ...field(q, 'target').filter(({ value }) => !value.startsWith('effects:')),
    ]),
    ...entries(report['findings'], '/findings').flatMap((f) => [
      ...field(f, 'basis'),
      ...list(f.value['items']).flatMap((item, index) =>
        text(item, `${f.pointer}/items/${String(index)}`),
      ),
    ]),
  ];
  return [
    ...references.flatMap((reference) => checkReference(reference, report)),
    ...paths
      .filter(({ value }) => !isPathToken(value))
      .map(({ value, pointer }) =>
        violation('path-token', pointer, `"${value}" is not a path token or a reference`),
      ),
  ];
}

export const hasWrites = (report: Mapping): boolean => writesOf(report).length > 0;
