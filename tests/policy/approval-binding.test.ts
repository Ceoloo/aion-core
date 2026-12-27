import { describe, it, expect } from 'vitest';
import {
  ApprovalBinding,
  AuthorityId,
  ManualClock,
  MissionAuthority,
  approversRequiredBy,
  attenuateAuthority,
  capability,
  consumeActionApproval,
  createMission,
  createMissionApprovalVerifier,
  createRootAuthority,
  evaluateMissionApproval,
  evaluateMissionAuthority,
  hashApprovalBinding,
  hashGovernedAction,
  hashMissionAuthority,
  type ActionApprovalDeps,
  type MissionApprovalDeps,
} from '../../src/index.js';
import { AGENT, EARLIER, LATER, NOW, rawRequest } from './sentinel-fixtures.js';
import { action } from './action-fixtures.js';

const down = () => Promise.reject(new Error('down'));
type Fields = Record<string, unknown>;

function binding(overrides: Fields = {}, subject: Fields = {}): ApprovalBinding {
  return ApprovalBinding.parse({
    approvalId: 'apr_1', tenantId: 'tenant-a', missionId: 'msn_1', environment: 'staging',
    subject: {
      kind: 'action', actionId: 'gact_1', actionHash: hashGovernedAction(action()),
      capability: 'crm.write', resourceRef: 'crm/contact/1', maxUses: 1, ...subject,
    },
    policyVersion: 'v1', requestedByKind: 'agent', requestedByRef: AGENT,
    requiredApprovers: 1, selfApprovalAllowed: false, createdAt: EARLIER, expiresAt: LATER,
    ...overrides,
  });
}
const vote = (b: ApprovalBinding, who = 'act_alice', overrides: Fields = {}) => ({
  approvalId: b.approvalId, bindingHash: hashApprovalBinding(b), approve: true,
  decidedByKind: 'human', decidedByRef: who, decidedAt: EARLIER, ...overrides,
});

/** Counts uses the way a store must: check and add in one step. */
function deps(b: unknown, votes: unknown, overrides: Partial<ActionApprovalDeps> = {}) {
  let uses = 0;
  const d: ActionApprovalDeps = {
    clock: new ManualClock(NOW),
    lookupBinding: () => b,
    lookupVotes: () => votes,
    isAuthorizedApprover: ({ approverRef }) => approverRef !== 'act_mallory',
    selfApprovalPermitted: false,
    claimUse: ({ maxUses }) => (uses < maxUses ? (uses++, true) : false),
    ...overrides,
  };
  return { d, uses: () => uses };
}
const ask = (overrides: Fields = {}) => ({ approvalId: 'apr_1', action: action(), obligations: [], ...overrides });

describe('action approvals (AIO-172)', () => {
  it('is single use, and lets the exact action through once', async () => {
    const b = binding();
    const { d } = deps(b, [vote(b)]);
    expect(await consumeActionApproval(ask(), d)).toEqual({
      allowed: true, binding: b, bindingHash: hashApprovalBinding(b), approverRefs: ['act_alice'],
    });
    expect(await consumeActionApproval(ask(), d)).toMatchObject({ allowed: false, reasonCode: 'already_used' });
  });

  it('allows only the reuse that was approved, even when raced', async () => {
    const b = binding({}, { maxUses: 3 });
    const { d } = deps(b, [vote(b)]);
    const results = await Promise.all(Array.from({ length: 5 }, () => consumeActionApproval(ask(), d)));
    expect(results.filter((r) => r.allowed)).toHaveLength(3);
    expect(() => binding({}, { maxUses: 0 })).toThrow();
    expect(() => binding({}, { maxUses: 101 })).toThrow();
    expect(() => binding({}, { maxUses: undefined })).toThrow();
  });

  it('refuses an action that differs in any way from the approved one', async () => {
    const b = binding();
    const cases: [string, Fields][] = [
      ['subject_altered', { payloadHash: 'a'.repeat(64) }],
      ['subject_altered', { capability: 'crm.read' }],
      ['subject_altered', { resourceRef: 'crm/contact/2' }],
      ['subject_altered', { actorRef: 'agt_2' }],
      ['subject_altered', { executionId: 'exe_2' }],
      ['subject_altered', { policyVersion: 'v2' }],
      ['scope_mismatch', { actionId: 'gact_2' }],
      ['scope_mismatch', { missionId: 'msn_2' }],
      ['scope_mismatch', { environment: 'production' }],
      ['tenant_mismatch', { tenantId: 'tenant-b' }],
    ];
    for (const [reasonCode, change] of cases) {
      const { d, uses } = deps(b, [vote(b)]);
      expect(await consumeActionApproval(ask({ action: action(change) }), d)).toMatchObject({ allowed: false, reasonCode });
      expect(uses()).toBe(0);
    }
    const old = binding({ policyVersion: 'v0' });
    expect(await consumeActionApproval(ask(), deps(old, [vote(old)]).d)).toMatchObject({ reasonCode: 'stale_policy' });
    const misleading = binding({}, { resourceRef: 'crm/contact/9' });
    expect(await consumeActionApproval(ask(), deps(misleading, [vote(misleading)]).d)).toMatchObject({ reasonCode: 'subject_altered' });
  });

  it('voids votes when the terms change after voting', async () => {
    const signed = binding();
    for (const changed of [
      binding({}, { maxUses: 50 }), binding({ expiresAt: '2027-01-01T00:00:00.000Z' }),
      binding({ requestedByRef: 'act_other' }), binding({ selfApprovalAllowed: true }),
    ]) {
      expect(await consumeActionApproval(ask(), deps(changed, [vote(signed)]).d)).toMatchObject({ reasonCode: 'vote_altered' });
    }
  });

  it('counts distinct, authorized approvers towards the quorum', async () => {
    const b = binding({ requiredApprovers: 2 });
    const run = (votes: unknown) => consumeActionApproval(ask(), deps(b, votes).d);
    expect(await run([vote(b), vote(b, 'act_bob')])).toMatchObject({ allowed: true, approverRefs: ['act_alice', 'act_bob'] });
    expect(await run([vote(b), vote(b)])).toMatchObject({ reasonCode: 'quorum_not_met' });
    expect(await run([])).toMatchObject({ reasonCode: 'quorum_not_met' });
    expect(await run([vote(b), vote(b, 'act_mallory')])).toMatchObject({ reasonCode: 'unauthorized_approver' });
    expect(await run([vote(b), vote(b, 'act_bob'), vote(b, 'act_eve', { approve: false })])).toMatchObject({ reasonCode: 'rejected' });
  });

  it('never accepts a smaller quorum than policy asked for', async () => {
    const quorum = { kind: 'quorum', approvers: 3 } as const;
    expect(approversRequiredBy([])).toBe(1);
    expect(approversRequiredBy([{ kind: 'approval' }, quorum, { kind: 'quorum', approvers: 2 }])).toBe(3);
    const b = binding({ requiredApprovers: 2 });
    const { d } = deps(b, [vote(b), vote(b, 'act_bob')]);
    expect(await consumeActionApproval(ask({ obligations: [quorum] }), d)).toMatchObject({ reasonCode: 'quorum_too_low' });
  });

  it('forbids self-approval unless both the policy and the binding allow it', async () => {
    for (const [allowedByBinding, permitted, ok] of [[false, false, false], [true, false, false], [false, true, false], [true, true, true]] as const) {
      const b = binding({ requestedByKind: 'human', requestedByRef: 'act_alice', selfApprovalAllowed: allowedByBinding });
      expect(await consumeActionApproval(ask(), deps(b, [vote(b)], { selfApprovalPermitted: permitted }).d))
        .toMatchObject(ok ? { allowed: true } : { reasonCode: 'self_approved' });
    }
    // The person acting is "self" even when someone else filed the request.
    const act = action({ actorKind: 'human', actorRef: 'act_alice' });
    const b = binding({}, { actionHash: hashGovernedAction(act) });
    expect(await consumeActionApproval(ask({ action: act }), deps(b, [vote(b)]).d)).toMatchObject({ reasonCode: 'self_approved' });
  });

  it('refuses stale, early and out-of-window records', async () => {
    const b = binding();
    const at = (iso: string) => ({ clock: new ManualClock(iso) });
    expect(await consumeActionApproval(ask(), deps(b, [vote(b)], at(LATER)).d)).toMatchObject({ reasonCode: 'expired' });
    expect(await consumeActionApproval(ask(), deps(b, [vote(b)], at('2026-06-01T10:00:00.000Z')).d)).toMatchObject({ reasonCode: 'not_yet_valid' });
    expect(await consumeActionApproval(ask(), deps(b, [vote(b, 'act_alice', { decidedAt: '2026-06-01T12:30:00.000Z' })]).d)).toMatchObject({ reasonCode: 'not_yet_valid' });
    for (const decidedAt of ['2026-06-01T10:59:59.000Z', LATER]) {
      expect(await consumeActionApproval(ask(), deps(b, [vote(b, 'act_alice', { decidedAt })]).d)).toMatchObject({ reasonCode: 'vote_altered' });
    }
    const clock = new ManualClock(NOW);
    const claimUse = () => { clock.advance(3_600_000); return true; };
    expect(await consumeActionApproval(ask(), deps(b, [vote(b)], { clock, claimUse }).d)).toMatchObject({ reasonCode: 'expired' });
  });

  it('refuses whenever a record or dependency cannot be trusted', async () => {
    const b = binding();
    const ok = [vote(b)];
    const cases: [string, unknown, unknown, Partial<ActionApprovalDeps>][] = [
      ['unknown_approval', null, [], {}],
      ['malformed_approval', { ...b, approvalId: 'apr_2' }, ok, {}],
      ['malformed_approval', { ...b, note: 'x' }, ok, {}],
      ['malformed_approval', b, null, {}],
      ['malformed_approval', b, [vote(b, 'act_alice', { decidedByKind: 'agent' })], {}],
      ['malformed_approval', b, [vote(b, 'act_alice', { approvalId: 'apr_2' })], {}],
      ['approval_unavailable', b, ok, { lookupBinding: down }],
      ['approval_unavailable', b, ok, { lookupVotes: down }],
      ['approval_unavailable', b, ok, { isAuthorizedApprover: down }],
      ['unauthorized_approver', b, ok, { isAuthorizedApprover: () => 'yes' }],
      ['use_unavailable', b, ok, { claimUse: down }],
      ['use_unavailable', b, ok, { claimUse: () => 1 }],
      ['approval_misconfigured', b, ok, { clock: { now: () => new Date(NaN), isoNow: () => '' } }],
    ];
    for (const [reasonCode, record, votes, overrides] of cases) {
      expect(await consumeActionApproval(ask(), deps(record, votes, overrides).d)).toMatchObject({ allowed: false, reasonCode });
    }
    for (const input of [undefined, ask({ obligations: undefined }), ask({ force: true })]) {
      expect(await consumeActionApproval(input, deps(b, ok).d)).toMatchObject({ reasonCode: 'malformed_request' });
    }
  });
});

describe('mission authority approvals (AIO-172)', () => {
  const sponsor = createRootAuthority({
    authorityId: AuthorityId.parse('auth_sponsor'), subject: { kind: 'human', ref: 'act_sponsor' },
    tenantId: 'tenant-a', grantReason: 'test', capabilities: [capability('crm.write')],
    dataScopes: ['crm.contacts'], maxRiskLevel: 'R2', budget: 100, createdAt: EARLIER,
  });
  const authority = MissionAuthority.parse({
    missionId: 'msn_1', sponsorRef: 'act_sponsor', environment: 'staging',
    resourceRefs: ['crm/contact/1'], startsAt: EARLIER, delegationDepth: 0, maxDelegationDepth: 0,
    approval: { required: true, approvalId: 'apr_1' },
    delegation: attenuateAuthority(sponsor, {
      authorityId: AuthorityId.parse('auth_root'), subject: { kind: 'orchestrator', ref: AGENT },
      grantReason: 'test', budget: 50, expiresAt: LATER, createdAt: EARLIER,
    }),
  });
  const standing = (overrides: Fields = {}, of = authority) => binding({
    subject: { kind: 'mission_authority', authorityId: 'auth_root', authorityHash: hashMissionAuthority(of) },
    ...overrides,
  });
  const missionDeps = (b: ApprovalBinding, votes: unknown[] = [vote(b)], overrides: Partial<MissionApprovalDeps> = {}): MissionApprovalDeps => ({
    ...deps(b, votes).d,
    lookupMissionAuthority: () => authority,
    lookupPolicyVersion: () => 'v1',
    requiredApprovers: 1,
    ...overrides,
  });
  const key = { tenantId: 'tenant-a', missionId: 'msn_1', authorityId: 'auth_root', approvalId: 'apr_1' };

  it('plugs into the mission check from AIO-168', async () => {
    const run = (b: ApprovalBinding, votes?: unknown[]) =>
      evaluateMissionAuthority(
        { request: rawRequest, missionAuthorityId: 'auth_root', riskLevel: 'R1', estimatedCost: 1 },
        {
          clock: new ManualClock(NOW),
          lookupMission: () => createMission({ missionId: 'msn_1', name: 'm', owner: 'o', objective: 'x', createdAt: EARLIER }),
          lookupMissionAuthority: () => authority,
          lookupSponsorAuthority: () => sponsor,
          lookupSpend: () => 0,
          verifyApproval: createMissionApprovalVerifier(missionDeps(b, votes)),
        },
      );
    expect(await run(standing())).toMatchObject({ allowed: true });
    expect(await run(standing(), [])).toMatchObject({ reasonCode: 'approval_missing' });
    expect(await run(standing({ expiresAt: NOW }))).toMatchObject({ reasonCode: 'approval_missing' });
  });

  it('is void once the authority changes', async () => {
    const wider = MissionAuthority.parse({ ...authority, delegation: { ...authority.delegation, budget: 90 } });
    const b = standing();
    expect(await evaluateMissionApproval(key, missionDeps(b, [vote(b)], { lookupMissionAuthority: () => wider }))).toMatchObject({ reasonCode: 'subject_altered' });
  });

  it('refuses the sponsor, a small quorum, an old policy or an action approval', async () => {
    const cases: [string, ApprovalBinding, string, Partial<MissionApprovalDeps>][] = [
      ['self_approved', standing({ selfApprovalAllowed: true }), 'act_sponsor', { selfApprovalPermitted: true }],
      ['quorum_too_low', standing(), 'act_alice', { requiredApprovers: 2 }],
      ['approval_misconfigured', standing(), 'act_alice', { requiredApprovers: 0 }],
      ['stale_policy', standing(), 'act_alice', { lookupPolicyVersion: () => 'v2' }],
      ['approval_unavailable', standing(), 'act_alice', { lookupPolicyVersion: () => undefined }],
      ['approval_unavailable', standing(), 'act_alice', { lookupMissionAuthority: down }],
      ['malformed_approval', standing(), 'act_alice', { lookupMissionAuthority: () => null }],
      ['scope_mismatch', binding(), 'act_alice', {}],
    ];
    for (const [reasonCode, b, who, overrides] of cases) {
      expect(await evaluateMissionApproval(key, missionDeps(b, [vote(b, who)], overrides))).toMatchObject({ allowed: false, reasonCode });
    }
    const b = standing();
    for (const [reasonCode, change] of [['scope_mismatch', { approvalId: 'apr_2' }], ['scope_mismatch', { missionId: 'msn_2' }], ['tenant_mismatch', { tenantId: 'tenant-b' }]] as const) {
      expect(await evaluateMissionApproval({ ...key, ...change }, missionDeps(b))).toMatchObject({ reasonCode });
    }
    // A mission approval is not an action approval either.
    expect(await consumeActionApproval(ask(), deps(b, [vote(b)]).d)).toMatchObject({ reasonCode: 'scope_mismatch' });
  });
});
