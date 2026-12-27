import {
  EVIDENCE_STAGES,
  EvidenceLedgerRecord,
  EvidenceTrailKey,
  type EvidenceFact,
  type EvidenceFinding,
  type EvidenceFindingCode,
  type EvidenceStage,
  type EvidenceTrailCheck,
} from '../contracts/evidence-ledger.js';

/** `result.status` of an action that did not run, as in the evidence pack. */
const DENIED_STATUS = 'denied';

/**
 * Is the evidence for one execution attempt complete and consistent (AIO-171)?
 *
 * Pure: give it every record stored for the key. It shows gaps and conflicts in
 * what it is given; it cannot know about a record that storage lost together
 * with its neighbours, which is what Data's signed checkpoints are for.
 */
export function checkEvidenceTrail(
  keyInput: unknown,
  records: readonly unknown[],
): EvidenceTrailCheck {
  const findings: EvidenceFinding[] = [];
  const add = (code: EvidenceFindingCode, index: number | null = null): void => {
    findings.push({ code, index });
  };
  const done = (): EvidenceTrailCheck => ({
    complete: findings.length === 0,
    findings,
  });

  const parsedKey = EvidenceTrailKey.safeParse(keyInput);
  if (!parsedKey.success) {
    add('malformed_key');
    return done();
  }
  const key = parsedKey.data;

  const ids = new Set<string>();
  const stages = new Map<EvidenceStage, EvidenceLedgerRecord[]>();
  let actionHash: string | undefined;
  records.forEach((input, index) => {
    const parsed = EvidenceLedgerRecord.safeParse(input);
    if (!parsed.success) return add('malformed_record', index);
    const record = parsed.data;
    // A foreign record is reported and then ignored: it can neither fill a gap
    // nor affect any other finding.
    if (record.tenantId !== key.tenantId) return add('tenant_mismatch', index);
    if (ids.has(record.recordId)) return add('duplicate_record_id', index);
    ids.add(record.recordId);
    if (
      record.missionId !== key.missionId ||
      record.actionId !== key.actionId ||
      record.traceId !== key.traceId ||
      (record.executionId !== null && record.executionId !== key.executionId)
    ) {
      return add('correlation_mismatch', index);
    }
    actionHash ??= record.actionHash;
    if (record.actionHash !== actionHash) return add('action_altered', index);

    const { stage } = record.fact;
    const sameStage = stages.get(stage) ?? [];
    // Several approvals may be tried; every other stage happens once.
    if (stage !== 'approval' && sameStage.length > 0) {
      return add('duplicate_stage', index);
    }
    stages.set(stage, [...sameStage, record]);
  });

  const factOf = <S extends EvidenceStage>(stage: S) =>
    stages.get(stage)?.[0]?.fact as
      | Extract<EvidenceFact, { stage: S }>
      | undefined;
  const decision = factOf('decision')?.decision;
  const result = factOf('result');
  const executed = stages.has('execution');
  const granted = (stages.get('approval') ?? []).some(
    ({ fact }) => fact.stage === 'approval' && fact.status === 'granted',
  );

  if (!stages.has('intent')) add('missing_intent');
  if (decision === undefined) add('missing_decision');
  if (!result) add('missing_result');
  if (executed) {
    if (decision === 'deny') add('executed_without_authorization');
    if (decision === 'gated' && !granted) add('missing_approval');
  } else if (
    decision === 'allow' ||
    key.executionId !== null ||
    (result !== undefined && result.status !== DENIED_STATUS)
  ) {
    // Something ran, or should have, and nothing says so.
    add('missing_execution');
  }

  // Stages in order, each no earlier than the latest record of the one before.
  let latest = -Infinity;
  for (const stage of EVIDENCE_STAGES) {
    const times = (stages.get(stage) ?? []).map((r) => Date.parse(r.recordedAt));
    if (times.length === 0) continue;
    if (Math.min(...times) < latest) add('out_of_order');
    latest = Math.max(latest, ...times);
  }
  return done();
}
