// The course of a run, as its report tells it: stages, mode, outcome and effects
// (core/CONFORMANCE.md section 2.4).

import type { Violation } from '../types.ts';
import { entries, isMapping, list, violation, type Entry, type Mapping } from './data.ts';
import {
  answerOf,
  approvalOf,
  idsOf,
  isApproved,
  questionsOf,
  stagesOf,
  writesOf,
} from './report-data.ts';

// PS-SKL-001.
const STAGE_SEQUENCE =
  /^discover bootstrap resolve persist execute( resolve persist execute)* validate( persist)?$/;

// The skip reasons of each stage (SKILL-CONTRACT section 3.4). A stage without any never skips.
const STOPPED = ['upstream-blocked', 'cancelled'];
const SKIP_REASONS = new Map([
  ['bootstrap', ['contract-execution', 'no-primary-contract', ...STOPPED]],
  ['resolve', STOPPED],
  ['persist', ['nothing-to-persist', 'deferred', 'non-interactive', ...STOPPED]],
  ['execute', STOPPED],
]);

const isBlockedOrFailed = ({ value }: Entry): boolean =>
  value['status'] === 'blocked' || value['status'] === 'failed';

const isSkippedFor = ({ value }: Entry, ...reasons: unknown[]): boolean =>
  value['status'] === 'skipped' && reasons.includes(value['reason']);

/** Whether something kept the run from reaching all of its stages. */
const isCutShort = (report: Mapping): boolean =>
  report['outcome'] === 'cancelled' ||
  stagesOf(report).some((e) => isBlockedOrFailed(e) || isSkippedFor(e, 'cancelled'));

/** What is wrong with the skip reason of the entry at an index, or with its absence. */
function skipProblem(report: Mapping, entry: Entry, index: number): string | null {
  const { stage, status, reason } = entry.value;
  const { interactive } = report;
  if (typeof stage !== 'string' || typeof status !== 'string') return null;
  if (status !== 'skipped') {
    if (reason !== undefined) return 'only a skipped entry has a reason';
    return stage === 'persist' && interactive === false
      ? 'a non-interactive run writes nothing, so "persist" is skipped'
      : null;
  }
  const allowed = SKIP_REASONS.get(stage);
  if (!allowed) return `"${stage}" is never skipped`;
  if (typeof reason !== 'string') return 'a skipped entry needs a reason';
  if (!allowed.includes(reason)) return `"${reason}" is not a reason to skip "${stage}"`;

  const stages = stagesOf(report);
  const earlier = stages.slice(0, index);
  // The first reason that applies is the one recorded (SKILL-CONTRACT section 3.4).
  if (earlier.some(isBlockedOrFailed) !== (reason === 'upstream-blocked')) {
    return reason === 'upstream-blocked'
      ? 'no earlier entry is blocked or failed'
      : 'the reason is "upstream-blocked" after a blocked or failed entry';
  }
  if (reason === 'upstream-blocked') return null;
  if (reason === 'cancelled' && interactive === false) {
    return 'no operator can end a non-interactive run';
  }
  if (reason === 'non-interactive' && interactive === true) return 'the run is interactive';
  if (stage === 'persist' && interactive === false && reason !== 'non-interactive') {
    return `a non-interactive run skips "persist" with "non-interactive", not "${reason}"`;
  }
  if (reason === 'deferred') {
    const isStage = (name: string) => (e: Entry) => e.value['stage'] === name;
    if (!earlier.some(isStage('execute')) || earlier.some(isStage('validate'))) {
      return 'only the "persist" entry of a mid-execution re-entry can be deferred';
    }
    // PS-SKL-051.
    const last = stages.findIndex(isStage('validate'));
    const hasFinal = stages
      .slice(last)
      .some((e) => isStage('persist')(e) && !isSkippedFor(e, 'nothing-to-persist'));
    if (!hasFinal && !isCutShort(report)) {
      return 'no final "persist" entry follows to write what this one deferred';
    }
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
    const problem = skipProblem(report, entry, index);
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

const primaryPath = (type: string): string => `repo:${type.toUpperCase()}.md`;

/**
 * The modes that the mode table allows (SKILL-CONTRACT section 4.1). More than one when the
 * report does not show enough to choose.
 */
function modesFor(type: string, report: Mapping): string[] {
  const loaded = entries(report['sources'], '/sources')
    .map((s) => s.value)
    .filter((s) => s['loaded_in'] === 'discover');

  const hasBaseline = loaded.some(
    (s) =>
      s['kind'] === 'baseline' &&
      s['contract'] === type &&
      s['valid'] === true &&
      s['trust'] === 'trusted' &&
      /^(org|team)\//.test(String(s['path'])),
  );
  const bootstrap = hasBaseline ? 'policy-bootstrap' : 'raw-bootstrap';
  const modeWith = (contract: Mapping | undefined): string =>
    contract?.['valid'] === true && contract['status'] === 'approved'
      ? 'contract-execution'
      : bootstrap;

  // An invalid contract does not say what it is, so it is known by its path alone.
  const contracts = loaded.filter(
    (s) =>
      s['path'] === primaryPath(type) &&
      (s['valid'] !== true || (s['kind'] === 'contract' && s['contract'] === type)),
  );
  const trusted = contracts.find((s) => s['trust'] === 'trusted');
  const provisional = contracts.find((s) => s['trust'] === 'provisional');
  const isAdmitted = questionsOf(report).some((q) => {
    const { source, selected } = answerOf(q);
    const isProvisional = q.value['topic'] === 'patstack.provisional';
    return isProvisional && source === 'human' && selected === 'use-working-tree';
  });
  if (!isAdmitted) return [modeWith(trusted)];
  if (provisional) return [modeWith(provisional)];
  // Unchanged in the working tree, or deleted there: no source is listed in either case.
  return [...new Set([modeWith(trusted), bootstrap])];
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
  const modes = type === null ? ['contract-execution'] : modesFor(type, report);
  if (modes.includes(mode)) return found;
  const wanted = modes.map((name) => `"${name}"`).join(' or ');
  return [violation('mode', '/mode', `the mode table gives ${wanted}, not "${mode}"`), ...found];
}

/** What the report cannot settle for CHK-041. */
export function modeGaps(report: Mapping, manifest: Mapping | null): string[] {
  if (!manifest) return ['mode-table'];
  const type = primaryType(manifest);
  return type !== null && modesFor(type, report).length > 1 ? ['working-tree-contract'] : [];
}

const verificationOf = (report: Mapping): Entry[] =>
  entries(report['verification'], '/verification');

const declaredChecks = (manifest: Mapping | null): Mapping[] =>
  entries(manifest?.['verification'], '/verification').map((c) => c.value);

/**
 * Whether the operator refused the bootstrap proposal, which ends the run (PS-BST-009), or
 * `null` when the report does not show it.
 */
function isBootstrapRefused(report: Mapping, manifest: Mapping | null): boolean | null {
  if (report['mode'] !== 'raw-bootstrap' && report['mode'] !== 'policy-bootstrap') return false;
  if (!manifest) return null;
  const type = primaryType(manifest);
  if (type === null) return false;
  const path = primaryPath(type);

  // An empty proposal is not shown: the first "persist" is skipped, and a later one that ran
  // asked about something else.
  const persists = stagesOf(report).filter((e) => e.value['stage'] === 'persist');
  const isShown = (e: Entry): boolean => e.value['status'] !== 'skipped';
  if (persists[0] && !isShown(persists[0]) && persists.some(isShown)) return false;

  const first = questionsOf(report)
    .filter((q) => q.value['kind'] === 'approval' && q.value['target'] === path)
    .find((q) => answerOf(q)['selected'] !== 'modify');
  const { source, selected } = first ? answerOf(first) : {};
  if (source !== 'human' || selected !== 'reject') return false;

  // The proposal can be empty when the file is approved and only not admitted
  // (BOOTSTRAP-PROTOCOL section 7).
  const isUnadmitted = entries(report['sources'], '/sources').some(
    ({ value }) =>
      value['path'] === path &&
      value['trust'] === 'provisional' &&
      value['valid'] === true &&
      value['status'] === 'approved',
  );
  return isUnadmitted ? null : true;
}

/** The outcomes that the rest of the report allows (PS-SKL-008). */
function outcomesOf(
  report: Mapping,
  manifest: Mapping | null,
  required: ReadonlySet<unknown>,
): string[] {
  const stages = stagesOf(report);
  if (
    stages.some((e) => isSkippedFor(e, 'cancelled')) ||
    isBootstrapRefused(report, manifest) === true
  ) {
    return ['cancelled'];
  }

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

/**
 * Whether the command of a check came from a record in the repository (PS-EXE-005), or `null`
 * when the report does not show it.
 */
function isRepositoryCommand(
  entry: Entry,
  report: Mapping,
  manifest: Mapping | null,
): boolean | null {
  const { check, source } = entry.value;
  if (typeof source === 'string' && source.startsWith('repo:')) return true;
  // Leaving `source` out, or naming another one, must not hide the record.
  const topic = declaredChecks(manifest).find((c) => c['id'] === check)?.['command_topic'];
  if (topic === undefined) return false;
  const sources = entries(report['resolved'], '/resolved')
    .filter((r) => r.value['topic'] === topic)
    .map((r) => String(r.value['source']));
  if (!sources.length) return null;
  const record = sources.find((resolved) => resolved.startsWith('repo:'));
  if (record === undefined || sources.includes(String(source))) return false;
  // `resolved` is as the run left it, so a final "persist" can have come after the command.
  const last = stagesOf(report).at(-1)?.value;
  const isWritten = writesOf(report).some((w) => record.startsWith(`${String(w.value['path'])}#`));
  return last?.['stage'] === 'persist' && last['status'] !== 'skipped' && isWritten ? null : true;
}

const commandsRun = (report: Mapping): Entry[] =>
  verificationOf(report).filter((entry) =>
    ['passed', 'failed', 'error'].includes(String(entry.value['status'])),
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

  const outcomes = outcomesOf(report, manifest, required);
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
    for (const entry of commandsRun(report)) {
      if (!isRepositoryCommand(entry, report, manifest) || isCommandApproved(entry, report)) {
        continue;
      }
      const message = 'a command from the repository ran without an approval of the same argv';
      found.push(violation('unapproved-command', `${entry.pointer}/approval`, message));
    }
  }
  return found;
}

/** What the report cannot settle for CHK-047. */
export function outcomeGaps(report: Mapping, manifest: Mapping | null): string[] {
  const origins = commandsRun(report).map((e) => isRepositoryCommand(e, report, manifest));
  const isUnattended = report['interactive'] === false;
  return [
    ...(manifest ? [] : ['declared-checks']),
    ...(isBootstrapRefused(report, manifest) === null ? ['refused-bootstrap'] : []),
    ...(isUnattended && origins.includes(true) ? ['allow-repo-commands'] : []),
    ...(origins.includes(null) ? ['command-source'] : []),
  ];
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
