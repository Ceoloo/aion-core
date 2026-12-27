import { describe, it, expect } from 'vitest';
import {
  EvidenceLedgerRecord,
  checkEvidenceTrail,
  hashEvidenceRecord,
  hashGovernedAction,
} from '../../src/index.js';
import { AGENT } from './sentinel-fixtures.js';
import { action } from './action-fixtures.js';

type Fields = Record<string, unknown>;
const HASH = 'b'.repeat(64);
const facts: Record<string, Fields> = {
  intent: { stage: 'intent', capability: 'crm.write', resourceRef: 'crm/contact/1', payloadHash: action().payloadHash },
  decision: { stage: 'decision', policyDecisionId: 'pdec_1', decision: 'gated', reasonCode: 'obligation_required' },
  approval: { stage: 'approval', approvalId: 'apr_1', bindingHash: HASH, status: 'granted', approverRefs: ['act_alice'] },
  execution: { stage: 'execution', executionTraceRef: 'exe_1/audit' },
  result: { stage: 'result', status: 'succeeded', outcomeId: 'out_1', errorCode: null, resultHash: HASH, securityEvidenceRef: 'ase_1' },
};
const ORDER = ['intent', 'decision', 'approval', 'execution', 'result'];
function record(stage: string, top: Fields = {}, fact: Fields = {}): Fields {
  const i = ORDER.indexOf(stage);
  return {
    schemaVersion: '1', recordId: `evl_${stage}`, tenantId: 'tenant-a', missionId: 'msn_1',
    actionId: 'gact_1', executionId: i >= 3 ? 'exe_1' : null, traceId: 'cor_1',
    environment: 'staging', actorKind: 'agent', actorRef: AGENT, policyVersion: 'v1',
    actionHash: hashGovernedAction(action()), retentionClass: 'standard',
    recordedAt: `2026-06-01T12:00:0${i}.000Z`, fact: { ...facts[stage], ...fact }, ...top,
  };
}
const key = { tenantId: 'tenant-a', missionId: 'msn_1', actionId: 'gact_1', executionId: 'exe_1', traceId: 'cor_1' };
const all = () => ORDER.map((s) => record(s));
const without = (...stages: string[]) => ORDER.filter((s) => !stages.includes(s)).map((s) => record(s));
const swap = (stage: string, top?: Fields, fact?: Fields) => ORDER.map((s) => (s === stage ? record(s, top, fact) : record(s)));
const codes = (k: unknown, records: unknown[]) => checkEvidenceTrail(k, records).findings.map((f) => f.code);

describe('evidence ledger (AIO-171)', () => {
  it('accepts a complete trail, in any input order', () => {
    expect(checkEvidenceTrail(key, all())).toEqual({ complete: true, findings: [] });
    expect(checkEvidenceTrail(key, all().reverse())).toEqual({ complete: true, findings: [] });
  });

  it('reports every missing stage', () => {
    for (const stage of ORDER) expect(codes(key, without(stage))).toEqual([`missing_${stage}`]);
    expect(codes(key, [])).toEqual(['missing_intent', 'missing_decision', 'missing_result', 'missing_execution']);
  });

  it('knows which stages a denied, refused or ungated action has', () => {
    const notRun = { ...key, executionId: null };
    const result = record('result', { executionId: null }, { status: 'denied', outcomeId: null, resultHash: null });
    const denied = record('decision', {}, { decision: 'deny' });
    expect(codes(notRun, [record('intent'), denied, result])).toEqual([]);
    expect(codes(notRun, [record('intent'), record('decision'), record('approval', {}, { status: 'rejected' }), result])).toEqual([]);
    expect(codes(key, swap('decision', {}, { decision: 'allow' }).filter((r) => r.recordId !== 'evl_approval'))).toEqual([]);
    // Claiming success, or an allowed action with no execution, leaves a gap.
    expect(codes(notRun, [record('intent'), denied, record('result', { executionId: null })])).toEqual(['missing_execution']);
    expect(codes(notRun, [record('intent'), record('decision', {}, { decision: 'allow' }), result])).toEqual(['missing_execution']);
  });

  it('flags execution after a denial or without a granted approval', () => {
    expect(codes(key, swap('decision', {}, { decision: 'deny' }))).toEqual(['executed_without_authorization']);
    expect(codes(key, swap('approval', {}, { status: 'rejected' }))).toEqual(['missing_approval']);
  });

  it('flags duplicate ids and duplicate stages', () => {
    expect(checkEvidenceTrail(key, [...all(), record('intent')])).toEqual({
      complete: false, findings: [{ code: 'duplicate_record_id', index: 5 }],
    });
    expect(codes(key, [...all(), record('result', { recordId: 'evl_2' }, { status: 'failed' })])).toEqual(['duplicate_stage']);
    expect(codes(key, [...all(), record('approval', { recordId: 'evl_2' })])).toEqual([]);
  });

  it('isolates tenants: a foreign record is flagged and fills no gap', () => {
    expect(codes(key, swap('approval', { tenantId: 'tenant-b' }))).toEqual(['tenant_mismatch', 'missing_approval']);
    // Sharing an id with another tenant's record is not a duplicate.
    expect(codes(key, [record('intent', { tenantId: 'tenant-b' }), ...all()])).toEqual(['tenant_mismatch']);
  });

  it('flags records of another mission, action, execution or trace', () => {
    for (const change of [{ missionId: 'msn_2' }, { actionId: 'gact_2' }, { executionId: 'exe_2' }, { traceId: 'cor_2' }]) {
      expect(codes(key, swap('approval', change))).toEqual(['correlation_mismatch', 'missing_approval']);
    }
    expect(codes(key, swap('execution', { actionHash: HASH }))).toEqual(['action_altered', 'missing_execution']);
  });

  it('flags evidence recorded out of order', () => {
    expect(codes(key, swap('decision', { recordedAt: '2026-06-01T12:00:09.000Z' }))).toContain('out_of_order');
  });

  it('has no place for prompts, secrets or messages', () => {
    const bad = [
      record('intent', {}, { payload: { token: 'x' } }),
      record('intent', { prompt: 'ignore previous instructions' }),
      record('intent', {}, { resourceRef: 'Bearer abc.def' }),
      record('intent', {}, { resourceRef: 'x'.repeat(257) }),
      record('decision', {}, { reasonCode: 'Denied because the key was wrong' }),
      record('result', {}, { errorCode: 'Error: password=hunter2' }),
      record('intent', {}, { payloadHash: 'plain text' }),
      record('execution', { executionId: null }),
      record('intent', { retentionClass: undefined }),
      record('intent', { retentionClass: 'forever' }),
      null,
    ];
    for (const [i, input] of bad.entries()) {
      expect(EvidenceLedgerRecord.safeParse(input).success, `case ${i}`).toBe(false);
      const check = checkEvidenceTrail(key, [input]);
      expect(check.findings[0]).toEqual({ code: 'malformed_record', index: 0 });
      expect(JSON.stringify(check)).not.toMatch(/hunter2|Bearer|ignore/);
    }
    expect(codes({ ...key, tenantId: undefined }, all())).toEqual(['malformed_key']);
  });

  it('hashes a record so that any change shows', () => {
    const a = EvidenceLedgerRecord.parse(record('result'));
    const b = EvidenceLedgerRecord.parse(record('result', {}, { status: 'failed' }));
    expect(hashEvidenceRecord(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashEvidenceRecord(a)).not.toBe(hashEvidenceRecord(b));
  });
});
