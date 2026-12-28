// The course of a run, as its report tells it: stages, mode, outcome and effects
// (core/CONFORMANCE.md section 2.4).

import type { Violation } from '../types.ts';
import { entries, isMapping, list, violation, type Entry, type Mapping } from './data.ts';
import { answerOf, approvalOf, idsOf, isApproved, questionsOf, stagesOf } from './report-data.ts';

// PS-SKL-001.
const STAGE_SEQUENCE =
  /^discover bootstrap resolve persist execute( resolve persist execute)* validate( persist)?$/;

// The skip reasons of each stage (SKILL-CONTRACT section 3.4). A stage without any never skips.
const STOPPED = ['upstream-blocked', 'cancelled'];
const SKIP_REASONS: Record<string, string[]> = {
  bootstrap: ['contract-execution', 'no-primary-contract', ...STOPPED],
  resolve: STOPPED,
  persist: ['nothing-to-persist', 'deferred', 'non-interactive', ...STOPPED],
  execute: STOPPED,
};

const isBlockedOrFailed = ({ value }: Entry): boolean =>
  value['status'] === 'blocked' || value['status'] === 'failed';

const isSkippedFor = ({ value }: Entry, ...reasons: unknown[]): boolean =>
  value['status'] === 'skipped' && reasons.includes(value['reason']);

/** What is wrong with the skip reason of an entry, or with its absence. */
function skipProblem(entry: Entry, earlier: Entry[], interactive: unknown): string | null {
  const { stage, status, reason } = entry.value;
  if (typeof stage !== 'string' || typeof status !== 'string') return null;
  if (status !== 'skipped') {
    if (reason !== undefined) return 'only a skipped entry has a reason';
    return stage === 'persist' && interactive === false
      ? 'a non-interactive run writes nothing, so "persist" is skipped'
      : null;
  }
  const allowed = SKIP_REASONS[stage];
  if (!allowed) return `"${stage}" is never skipped`;
  if (typeof reason !== 'string') return 'a skipped entry needs a reason';
  if (!allowed.includes(reason)) return `"${reason}" is not a reason to skip "${stage}"`;

  const seen = (name: string) => earlier.some((e) => e.value['stage'] === name);
  if (reason === 'deferred' && (!seen('execute') || seen('validate'))) {
    return 'only the "persist" entry of a mid-execution re-entry can be deferred';
  }
  if (reason === 'upstream-blocked' && !earlier.some(isBlockedOrFailed)) {
    return 'no earlier entry is blocked or failed';
  }
  if (reason === 'non-interactive' && interactive === true) return 'the run is interactive';
  if (reason === 'cancelled' && interactive === false) {
    return 'no operator can end a non-interactive run';
  }
  if (stage === 'persist' && interactive === false && reason !== 'upstream-blocked') {
    return reason === 'non-interactive'
      ? null
      : `a non-interactive run skips "persist" with "non-interactive", not "${reason}"`;
  }
  return null;
}

/** CHK-040, invariant I1. */
export function checkStages(report: Mapping): Violation[] {
  const stages = stagesOf(report);
  const found: Violation[] = [];

  if (Array.isArray(report['stages'])) {
    const sequence = stages.map((e) => String(e.value['stage'])).join(' ');
    if (!STAGE_SEQUENCE.test(sequence)) {
      found.push(
        violation('stage-sequence', '/stages', `"${sequence}" is not a sequence a run can take`),
      );
    }
  }

  let stopped = false; // by a blocked or failed entry, until "validate"
  for (const [index, entry] of stages.entries()) {
    if (entry.value['stage'] === 'validate') stopped = false;
    if (stopped) {
      if (!isSkippedFor(entry, 'upstream-blocked')) {
        const message = 'must be skipped with "upstream-blocked" after a blocked or failed entry';
        found.push(violation('upstream-blocked', entry.pointer, message));
      }
      continue;
    }
    const problem = skipProblem(entry, stages.slice(0, index), report['interactive']);
    if (problem !== null) found.push(violation('skip-reason', entry.pointer, problem));
    stopped = isBlockedOrFailed(entry) && entry.value['stage'] !== 'validate';
  }

  const findings = idsOf(entries(report['findings'], '/findings'));
  for (const { value, pointer } of entries(report['blocked_actions'], '/blocked_actions')) {
    const { finding } = value;
    if (typeof finding === 'string' && !findings.has(finding)) {
      const message = `"${finding}" is not a finding of this report`;
      found.push(violation('blocked-finding', `${pointer}/finding`, message));
    }
  }
  return found;
}

/** The contract type of the skill's primary contract, or `null` when it declares none. */
function primaryType(manifest: Mapping): string | null {
  const primary = entries(manifest['contracts'], '/contracts').find(
    (c) => c.value['role'] === 'primary',
  );
  return primary ? String(primary.value['contract']) : null;
}

/** The mode that the mode table gives (SKILL-CONTRACT section 4.1). */
function modeFor(type: string, report: Mapping): string {
  const loaded = entries(report['sources'], '/sources')
    .map((s) => s.value)
    .filter((s) => s['loaded_in'] === 'discover' && s['contract'] === type);

  const contracts = loaded.filter(
    (s) => s['kind'] === 'contract' && s['path'] === `repo:${type.toUpperCase()}.md`,
  );
  const trusted = contracts.find((s) => s['trust'] === 'trusted');
  const provisional = contracts.find((s) => s['trust'] === 'provisional');
  const admitted = questionsOf(report).some((q) => {
    const { source, selected } = answerOf(q);
    const isProvisional = q.value['topic'] === 'patstack.provisional';
    return isProvisional && source === 'human' && selected === 'use-working-tree';
  });
  const contract = admitted ? (provisional ?? trusted) : trusted;
  if (contract?.['valid'] === true && contract['status'] === 'approved') {
    return 'contract-execution';
  }

  const hasBaseline = loaded.some(
    (s) =>
      s['kind'] === 'baseline' &&
      s['valid'] === true &&
      s['trust'] === 'trusted' &&
      /^(org|team)\//.test(String(s['path'])),
  );
  return hasBaseline ? 'policy-bootstrap' : 'raw-bootstrap';
}

/** Whether `bootstrap` ran, or was skipped, as the mode the report names says. */
function checkBootstrap(report: Mapping, type: string | null | undefined): Violation[] {
  const { mode } = report;
  const entry = stagesOf(report).find((e) => e.value['stage'] === 'bootstrap');
  // The run can stop before "bootstrap" in any mode.
  if (typeof mode !== 'string' || !entry || isSkippedFor(entry, ...STOPPED)) return [];

  const reasons = ['contract-execution', 'no-primary-contract'];
  if (type !== undefined) reasons.splice(type === null ? 0 : 1, 1); // the manifest says which
  const at = (message: string) => [violation('bootstrap-skip', entry.pointer, message)];
  if (mode === 'contract-execution' || type === null) {
    const wanted = reasons.map((reason) => `"${reason}"`).join(' or ');
    return isSkippedFor(entry, ...reasons) ? [] : at(`must be skipped with ${wanted}`);
  }
  return entry.value['status'] === 'skipped' ? at(`must run in the mode "${mode}"`) : [];
}

/** CHK-041, invariant I2. Without a manifest, only the mode and `bootstrap` are compared. */
export function checkMode(report: Mapping, manifest: Mapping | null): Violation[] {
  const { mode } = report;
  const type = manifest ? primaryType(manifest) : undefined;
  const found = checkBootstrap(report, type);
  if (type === undefined || typeof mode !== 'string') return found;
  const expected = type === null ? 'contract-execution' : modeFor(type, report);
  return mode === expected
    ? found
    : [violation('mode', '/mode', `the mode table gives "${expected}", not "${mode}"`), ...found];
}

const verificationOf = (report: Mapping): Entry[] =>
  entries(report['verification'], '/verification');

const declaredChecks = (manifest: Mapping | null): Mapping[] =>
  entries(manifest?.['verification'], '/verification').map((c) => c.value);

/** The outcomes that the rest of the report allows (PS-SKL-008). */
function outcomesOf(report: Mapping, required: ReadonlySet<unknown>): string[] {
  const stages = stagesOf(report);
  if (stages.some((e) => isSkippedFor(e, 'cancelled'))) return ['cancelled'];

  const statuses = verificationOf(report)
    .filter(({ value }) => value['required'] === true || required.has(value['check']))
    .map(({ value }) => value['status']);
  const has = (status: string) => stages.some((e) => e.value['status'] === status);
  let outcome = 'succeeded';
  if (has('failed') || statuses.includes('failed') || statuses.includes('error')) {
    outcome = 'failed';
  } else if (
    has('blocked') ||
    list(report['blocked_actions']).length ||
    statuses.includes('not-run')
  ) {
    outcome = 'blocked';
  }
  // An operator who ends the run in "execute" or "validate" leaves no entry to skip.
  return report['interactive'] === false ? [outcome] : [outcome, 'cancelled'];
}

/** Whether the command of a check came from a record in the repository (PS-EXE-005). */
function isRepositoryCommand(entry: Entry, report: Mapping, manifest: Mapping | null): boolean {
  const { check, source } = entry.value;
  if (typeof source === 'string') return source.startsWith('repo:');
  // Leaving `source` out must not hide it.
  const topic = declaredChecks(manifest).find((c) => c['id'] === check)?.['command_topic'];
  return entries(report['resolved'], '/resolved').some(
    ({ value }) =>
      topic !== undefined &&
      value['topic'] === topic &&
      String(value['source']).startsWith('repo:'),
  );
}

const repositoryCommandsRun = (report: Mapping, manifest: Mapping | null): Entry[] =>
  verificationOf(report).filter(
    (entry) =>
      ['passed', 'failed', 'error'].includes(String(entry.value['status'])) &&
      isRepositoryCommand(entry, report, manifest),
  );

function isCommandApproved(entry: Entry, report: Mapping): boolean {
  const approval = approvalOf(report, entry);
  const { command } = entry.value;
  return (
    approval !== undefined &&
    isApproved(approval) &&
    Array.isArray(command) &&
    JSON.stringify(approval.value['target']) === JSON.stringify(command)
  );
}

/** CHK-047, invariant I8. */
export function checkOutcome(report: Mapping, manifest: Mapping | null): Violation[] {
  const { outcome } = report;
  const checks = verificationOf(report);
  const declared = declaredChecks(manifest);
  const required = new Set(declared.filter((c) => c['required'] === true).map((c) => c['id']));
  const found: Violation[] = [];

  const outcomes = outcomesOf(report, required);
  if (typeof outcome === 'string' && !outcomes.includes(outcome)) {
    const [expected] = outcomes;
    const message = `the rest of the report gives "${String(expected)}", not "${outcome}"`;
    found.push(violation('outcome', '/outcome', message));
  }
  if (Array.isArray(report['verification'])) {
    const reported = new Set(checks.map((c) => c.value['check']));
    for (const id of required) {
      if (reported.has(id)) continue;
      const message = `the required check "${String(id)}" has no entry`;
      found.push(violation('missing-check', '/verification', message));
    }
  }
  for (const { value, pointer } of checks) {
    const wanted = declared.find((c) => c['id'] === value['check'])?.['required'];
    if (typeof wanted === 'boolean' && value['required'] === !wanted) {
      const message = `the manifest declares "required: ${String(wanted)}"`;
      found.push(violation('required-flag', `${pointer}/required`, message));
    }
  }
  if (report['interactive'] !== false) {
    for (const entry of repositoryCommandsRun(report, manifest)) {
      if (isCommandApproved(entry, report)) continue;
      const message = 'a command from the repository ran without an approval of the same argv';
      found.push(violation('unapproved-command', `${entry.pointer}/approval`, message));
    }
  }
  return found;
}

/** What the report cannot settle for CHK-047. */
export function outcomeGaps(report: Mapping, manifest: Mapping | null): string[] {
  const unattended =
    report['interactive'] === false && repositoryCommandsRun(report, manifest).length > 0;
  return [...(manifest ? [] : ['declared-checks']), ...(unattended ? ['allow-repo-commands'] : [])];
}

const EFFECTS = ['read-only', 'workspace-write', 'external-write'];

/** CHK-048, invariant I9. */
export function checkEffects(report: Mapping, manifest: Mapping | null): Violation[] {
  const effects = isMapping(report['effects']) ? report['effects'] : {};
  const { declared, observed, escalation_approved: isEscalated } = effects;
  const found: Violation[] = [];

  if (manifest && typeof declared === 'string' && declared !== manifest['effects']) {
    const message = `the manifest declares "${String(manifest['effects'])}"`;
    found.push(violation('declared-effects', '/effects/declared', message));
  }

  const approved = questionsOf(report)
    .filter(isApproved)
    .map((q) => EFFECTS.findIndex((level) => q.value['target'] === `effects:${level}`))
    .filter((level) => level >= 0);
  if (isEscalated === true && !approved.length) {
    const message = 'no question of this report shows an approved escalation';
    found.push(violation('escalation-approval', '/effects/escalation_approved', message));
    return found;
  }
  const [from, to] = [declared, observed].map((level) => EFFECTS.indexOf(String(level)));
  const limit = Math.max(from ?? -1, ...(isEscalated === true ? approved : []));
  if (from !== -1 && to !== undefined && to > limit) {
    const message = `"${String(observed)}" is above "${String(EFFECTS[limit])}"`;
    found.push(violation('effects-exceeded', '/effects/observed', message));
  }
  return found;
}

/** CHK-049, invariant I10. */
export function checkUnattended(report: Mapping): Violation[] {
  if (report['interactive'] !== false) return [];
  return [
    ...questionsOf(report)
      .filter((q) => answerOf(q)['source'] === 'human')
      .map((q) =>
        violation(
          'human-answer',
          `${q.pointer}/answer/source`,
          'nobody answers in a non-interactive run',
        ),
      ),
    ...entries(report['writes'], '/writes').map(({ pointer }) =>
      violation('unattended-write', pointer, 'a non-interactive run writes nothing'),
    ),
  ];
}
