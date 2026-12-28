// What several checks of a run report read from it.

import { entries, isMapping, list, type Entry, type Mapping, type Text } from './data.ts';

export const stagesOf = (report: Mapping): Entry[] => entries(report['stages'], '/stages');

export const questionsOf = (report: Mapping): Entry[] => entries(report['questions'], '/questions');

export const writesOf = (report: Mapping): Entry[] => entries(report['writes'], '/writes');

/** The items a write holds, as item references. */
export const writtenBy = ({ value, pointer }: Entry): Text[] =>
  list(value['items']).map((item, index) => ({
    value: `${String(value['path'])}#${String(item)}`,
    pointer: `${pointer}/items/${String(index)}`,
  }));

export const answerOf = ({ value }: Entry): Mapping =>
  isMapping(value['answer']) ? value['answer'] : {};

/** Whether the operator approved what the question asks. An assumed answer approves nothing. */
export function isApproved(question: Entry): boolean {
  const { source, selected } = answerOf(question);
  return question.value['kind'] === 'approval' && source === 'human' && selected === 'approve';
}

/** The approval question that an entry of `writes` or `verification` names. */
export const approvalOf = (report: Mapping, { value }: Entry): Entry | undefined =>
  questionsOf(report).find((q) => q.value['id'] === value['approval']);

export const idsOf = (found: Entry[]): Set<unknown> => new Set(found.map((e) => e.value['id']));
