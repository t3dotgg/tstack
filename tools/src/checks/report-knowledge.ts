// What a run asked, wrote and relied on, as its report tells it (core/CONFORMANCE.md section 2.4).

import { posix } from 'node:path';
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
import {
  answerOf,
  approvalOf,
  idsOf,
  isApproved,
  questionsOf,
  stagesOf,
  writesOf,
  writtenBy,
} from './report-data.ts';

const PROVISIONAL = 'patstack.provisional';

const isDecision = ({ value }: Entry): boolean => value['kind'] === 'decision';
const isAsking = (question: Entry): boolean =>
  isDecision(question) || question.value['kind'] === 'information';

const resolvedOf = (report: Mapping): Entry[] => entries(report['resolved'], '/resolved');

/** Whether the report shows that `topic` has a resolution that holds for some paths only. */
function isResolvedInParts(topic: unknown, report: Mapping): boolean {
  const resolutions = resolvedOf(report).filter((r) => r.value['topic'] === topic);
  const displaced = entries(report['overridden'], '/overridden').map((o) => o.value['item']);
  return resolutions.some(
    // What an exception waives for some paths still resolves the topic for the others.
    ({ value }) => value['applies_to'] !== undefined || displaced.includes(value['source']),
  );
}

/** CHK-042, invariant I3. */
export function checkResolvedTopics(report: Mapping): Violation[] {
  const questions = questionsOf(report);
  const resolved = resolvedOf(report).map((r) => r.value);
  // An answer that was written becomes the item that resolves its topic. So each written item
  // has the place of the question that approved it.
  const approved = new Map<string, number>();
  for (const write of writesOf(report)) {
    const place = questions.findIndex((q) => q.value['id'] === write.value['approval']);
    for (const { value: item } of writtenBy(write)) {
      approved.set(item, Math.max(place, approved.get(item) ?? -1));
    }
  }

  return questions.flatMap((question, asked) => {
    const { topic, reason, reopens } = question.value;
    if (!isAsking(question) || typeof topic !== 'string') return [];
    if (isResolvedInParts(topic, report)) return [];
    const item = resolved
      .filter((r) => r['topic'] === topic && hasForm('item-ref', r['source']))
      .map((r) => String(r['source']))
      .find(
        (source) =>
          !(reason === 'reopened' && reopens === source) && (approved.get(source) ?? -1) <= asked,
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

/** What the report cannot settle for CHK-042. */
export const resolvedTopicGaps = (report: Mapping): string[] =>
  questionsOf(report).some((q) => isResolvedInParts(q.value['topic'], report))
    ? ['question-paths']
    : [];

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

function checkOffer(question: Entry, interactive: unknown): Violation[] {
  const { value, pointer } = question;
  const { topic, persistence_offer: offer } = value;
  if (typeof topic !== 'string') return [];
  // The offer is recorded as shown, and nobody was shown this question.
  if (offer === undefined && interactive === false && !isDecision(question)) return [];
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
      ...checkOffer(question, report['interactive']),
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
  if (!path.startsWith('user:')) return null;
  // A profile belongs to its team or organization, wherever it is installed (PS-AUT-010). Many
  // disks do not tell `Profiles` from `profiles`.
  const place = posix.normalize(path.slice('user:'.length));
  return /^profiles\/(organization|team)\//i.test(place) ? null : 'user';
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

/** The topics that an item holds, as far as the report shows them. */
function topicsOf(item: string, report: Mapping): Set<string> {
  // What displaces an item resolves the same topic.
  const displacing = entries(report['overridden'], '/overridden')
    .filter((o) => o.value['item'] === item)
    .map((o) => o.value['by']);
  const sources = [item, ...displacing];
  return new Set(
    [
      ...resolvedOf(report).filter((r) => sources.includes(r.value['source'])),
      ...questionsOf(report).filter((q) => sources.includes(`task:${String(q.value['id'])}`)),
    ]
      .flatMap((entry) => field(entry, 'topic'))
      .map((topic) => topic.value),
  );
}

/** Whether something other than the answers on its topic can have produced a written item. */
function hasOtherOrigin(write: Entry, answers: Entry[], report: Mapping): boolean {
  const { path } = write.value;
  const isLasting = (question: Entry): boolean => {
    const { selected } = answerOf(question);
    const { kind, reason, target } = question.value;
    if (kind === 'approval') return selected === 'modify' && target === path;
    return (
      (reason === 'conflict' && selected === 'change-item') ||
      (reason === 'drift' && (selected === 'adopt' || selected === 'keep'))
    );
  };
  // A bootstrap adopts what already resolved the topic (PS-BST-050).
  const isAdopted =
    answers.some((q) => q.value['reason'] === 'reopened') &&
    stagesOf(report).some(
      ({ value }) => value['stage'] === 'bootstrap' && value['status'] === 'completed',
    );
  // A repair or a migration keeps the items of the file (PS-DEC-012, PS-DRF-010).
  const isRepaired = entries(report['sources'], '/sources').some(
    ({ value }) => value['path'] === path && value['valid'] === false,
  );
  // A corrected item comes from the evidence of the run (GOVERNANCE-DRIFT section 7).
  const isCorrected = entries(report['findings'], '/findings').some(
    ({ value }) => value['code'] === 'correction',
  );
  return isAdopted || isRepaired || isCorrected || questionsOf(report).some(isLasting);
}

interface TaskOnly {
  topic: string;
  pointer: string; // of the written item
  isCertain: boolean; // that the answer, and nothing else, produced it
}

/** The written items whose topic was answered, and every answer was for the task only. */
function writtenTaskAnswers(report: Mapping): TaskOnly[] {
  const answered = questionsOf(report).filter(
    (q) => isAsking(q) && ['human', 'assumed'].includes(String(answerOf(q)['source'])),
  );
  return writesOf(report).flatMap((write) =>
    writtenBy(write).flatMap(({ value: item, pointer }) =>
      [...topicsOf(item, report)].flatMap((topic) => {
        const answers = answered.filter((q) => q.value['topic'] === topic);
        const isKept = (question: Entry): boolean => {
          const { scope } = answerOf(question);
          return scope !== undefined && scope !== 'task';
        };
        if (!topic.startsWith('task.') && (!answers.length || answers.some(isKept))) return [];
        const isCertain = topic.startsWith('task.') || !hasOtherOrigin(write, answers, report);
        return [{ topic, pointer, isCertain }];
      }),
    ),
  );
}

/** CHK-046, invariant I7. */
export const checkTaskAnswers = (report: Mapping): Violation[] =>
  writtenTaskAnswers(report)
    .filter((written) => written.isCertain)
    .map(({ topic, pointer }) =>
      topic.startsWith('task.')
        ? violation(
            'task-topic-written',
            pointer,
            `"${topic}" concerns this task only and is never written`,
          )
        : violation(
            'task-answer-written',
            pointer,
            `the answer on "${topic}" was for this task only`,
          ),
    );

/** What the report cannot settle for CHK-046. */
export const taskAnswerGaps = (report: Mapping): string[] => [
  ...(hasWrites(report) ? ['written-topics'] : []),
  ...(writtenTaskAnswers(report).some((written) => !written.isCertain) ? ['write-origin'] : []),
];

/** Whether a value has the form of a path token or a reference, and stays under its root. */
const isPathToken = (value: string): boolean =>
  !/[:/]\.\.(?=[/#]|$)/.test(value) &&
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
  const used = [
    ...resolvedOf(report).flatMap((r) => field(r, 'source')),
    ...entries(report['overridden'], '/overridden').flatMap((o) => [
      ...field(o, 'item'),
      ...field(o, 'by'),
    ]),
  ];
  const cited = entries(report['findings'], '/findings').flatMap((f) => [
    ...field(f, 'basis'),
    ...list(f.value['items']).flatMap((item, index) =>
      text(item, `${f.pointer}/items/${String(index)}`),
    ),
  ]);
  const paths = [
    ...used,
    ...cited,
    ...entries(report['sources'], '/sources').flatMap((s) => field(s, 'path')),
    ...writesOf(report).flatMap((w) => field(w, 'path')),
    ...entries(report['proposals'], '/proposals').flatMap((p) => field(p, 'target')),
    ...entries(report['verification'], '/verification').flatMap((v) => field(v, 'source')),
    ...questionsOf(report).flatMap((q) => [
      ...field(q, 'reopens'),
      ...field(q, 'target').filter(({ value }) => !value.startsWith('effects:')),
    ]),
  ];
  const everywhere = resolvedOf(report).filter((r) => r.value['applies_to'] === undefined);
  return [
    ...used.flatMap((reference) => checkReference(reference, report)),
    ...duplicates(
      'resolved-twice',
      everywhere.flatMap((r) => field(r, 'topic')),
    ),
    // A finding can cite an item that the run could not use.
    ...cited
      .filter(({ value }) => !hasForm('item-ref', value))
      .flatMap((reference) => checkReference(reference, report)),
    ...paths
      .filter(({ value }) => !isPathToken(value))
      .map(({ value, pointer }) =>
        violation('path-token', pointer, `"${value}" is not a path token or a reference`),
      ),
  ];
}

export const hasWrites = (report: Mapping): boolean => writesOf(report).length > 0;
