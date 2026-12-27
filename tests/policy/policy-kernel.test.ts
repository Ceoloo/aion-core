import { describe, it, expect } from 'vitest';
import {
  KERNEL_DECISIONS,
  KernelDecision,
  ManualClock,
  evaluatePolicyKernel,
  kernelDecisionPermits,
  toAuthorizationDecision,
  toPolicyDecisionKind,
  type Clock,
  type KernelObligation,
} from '../../src/index.js';
import {
  AGENT,
  EARLIER,
  LATER,
  NOW,
  bundle,
  kernelDeps,
  rawRequest,
  request,
  rule,
} from './sentinel-fixtures.js';

const requireRule = (ruleId: string, effect: string, obligation: KernelObligation) =>
  rule({ ruleId, effect, obligation });

describe('policy kernel (AIO-166)', () => {
  it('allows a covered request, bound and bounded, and is deterministic', async () => {
    const decision = await evaluatePolicyKernel(request, kernelDeps());
    expect(decision).toMatchObject({
      decisionId: 'pdec_1',
      decision: 'ALLOW',
      reasonCode: 'allowed_by_rule',
      matchedRuleIds: ['allow-write'],
      obligations: [],
      request: rawRequest,
      policyVersion: 'v1',
      evaluatedAt: NOW,
      expiresAt: '2026-06-01T12:01:00.000Z',
    });
    expect(KernelDecision.parse(decision)).toEqual(decision);
    expect(await evaluatePolicyKernel(request, kernelDeps())).toEqual(decision);
  });

  it('explicit deny beats allow and every obligation, in any rule order', async () => {
    const rules = [
      rule({ actorRefs: '*', capabilities: '*', resourceRefs: '*' }),
      requireRule('ap', 'REQUIRE_APPROVAL', { kind: 'approval' }),
      rule({ ruleId: 'no', effect: 'DENY', tenants: '*' }),
    ];
    for (const ordered of [rules, [...rules].reverse()]) {
      expect(
        await evaluatePolicyKernel(request, kernelDeps(bundle(ordered))),
      ).toMatchObject({
        decision: 'DENY',
        reasonCode: 'explicit_deny',
        matchedRuleIds: ['no'],
        obligations: [],
        expiresAt: NOW,
      });
    }
  });

  it.each([
    ['REQUIRE_APPROVAL', { kind: 'approval' }],
    ['REQUIRE_QUORUM', { kind: 'quorum', approvers: 2 }],
    ['REQUIRE_ISOLATION', { kind: 'isolation', profile: 'sandbox' }],
    ['REQUIRE_REDACTION', { kind: 'redaction', dataClasses: ['pii'] }],
  ] as [string, KernelObligation][])(
    'returns %s with its obligation, and it is not an ALLOW',
    async (effect, obligation) => {
      const deps = kernelDeps(bundle([rule(), requireRule('r', effect, obligation)]));
      const decision = await evaluatePolicyKernel(request, deps);
      expect(decision).toMatchObject({ decision: effect, obligations: [obligation] });
      expect(kernelDecisionPermits(decision, request, deps.clock)).toBe(false);
    },
  );

  it('keeps every obligation when several rules apply', async () => {
    const decision = await evaluatePolicyKernel(
      request,
      kernelDeps(
        bundle([
          requireRule('a', 'REQUIRE_REDACTION', { kind: 'redaction', dataClasses: ['pii'] }),
          requireRule('b', 'REQUIRE_APPROVAL', { kind: 'approval' }),
          requireRule('c', 'REQUIRE_QUORUM', { kind: 'quorum', approvers: 3 }),
          requireRule('d', 'REQUIRE_APPROVAL', { kind: 'approval' }),
        ]),
      ),
    );
    expect(decision.decision).toBe('REQUIRE_QUORUM');
    expect(decision.obligations.map((o) => o.kind)).toEqual([
      'quorum',
      'approval',
      'redaction',
    ]);
  });

  it.each([
    ['tenants', ['tenant-b']],
    ['actorRefs', ['agent://aion/revenue/writer/agt_2']],
    ['actorKinds', ['human']],
    ['missionIds', ['msn_2']],
    ['capabilities', ['crm.read']],
    ['resourceRefs', ['crm/contact']],
    ['environments', ['production']],
  ])('default-denies when only %s differs', async (field, value) => {
    expect(
      await evaluatePolicyKernel(
        request,
        kernelDeps(bundle([rule({ [field]: value })])),
      ),
    ).toMatchObject({ decision: 'DENY', reasonCode: 'default_deny' });
  });

  it.each([
    ['version moved on', { version: 'v2' }],
    ['expired at this instant', { expiresAt: NOW }],
    ['not effective yet', { effectiveAt: LATER }],
  ])('denies a stale policy: %s', async (_name, overrides) => {
    expect(
      await evaluatePolicyKernel(request, kernelDeps(bundle([rule()], overrides))),
    ).toMatchObject({ decision: 'DENY', reasonCode: 'stale_policy' });
  });

  it.each([
    ['throws', () => { throw new Error('down'); }],
    ['rejects', () => Promise.reject(new Error('down'))],
    ['returns nothing', () => undefined],
  ])('denies when the policy service %s', async (_name, lookupPolicy) => {
    expect(
      await evaluatePolicyKernel(request, kernelDeps(undefined, { lookupPolicy })),
    ).toMatchObject({ decision: 'DENY', reasonCode: 'policy_unavailable' });
  });

  it.each([
    ['a selector is missing', bundle([rule({ tenants: undefined })])],
    ['a field is unknown', bundle([rule({ actorRef: AGENT })])],
    ['an effect is unknown', bundle([rule({ effect: 'PERMIT' })])],
    ['an obligation is missing', bundle([rule({ effect: 'REQUIRE_APPROVAL' })])],
    ['an ALLOW hides an obligation', bundle([rule({ obligation: { kind: 'approval' } })])],
    ['a quorum of one', bundle([rule({ effect: 'REQUIRE_QUORUM', obligation: { kind: 'quorum', approvers: 1 } })])],
    ['rule ids repeat', bundle([rule(), rule()])],
  ])('denies a malformed policy: %s', async (_name, policy) => {
    expect(
      await evaluatePolicyKernel(request, kernelDeps(policy)),
    ).toMatchObject({ decision: 'DENY', reasonCode: 'malformed_policy' });
  });

  it('denies a missing identity', async () => {
    const { actor: _actor, ...anonymous } = rawRequest;
    for (const input of [anonymous, { ...rawRequest, actor: null }, undefined, 'x']) {
      expect(await evaluatePolicyKernel(input, kernelDeps())).toMatchObject({
        decision: 'DENY',
        reasonCode: 'missing_identity',
        request: null,
      });
    }
  });

  it.each([
    ['stale_identity', { actor: { ...rawRequest.actor, expiresAt: NOW } }],
    ['stale_identity', { actor: { ...rawRequest.actor, verifiedAt: LATER } }],
    ['tenant_mismatch', { actor: { ...rawRequest.actor, tenantId: 'tenant-b' } }],
    ['tenant_mismatch', { resource: { ...rawRequest.resource, tenantId: 'tenant-b' } }],
    ['environment_mismatch', { actor: { ...rawRequest.actor, environment: 'production' } }],
    ['malformed_request', { policyVersion: undefined }],
    ['malformed_request', { missionId: 'run_1' }],
    ['malformed_request', { resource: { ...rawRequest.resource, resourceRef: '*' } }],
    ['malformed_request', { isAdmin: true }],
  ])('denies %s even under an allow-everything policy', async (code, overrides) => {
    const everything = rule({
      tenants: '*', actorRefs: '*', actorKinds: '*', missionIds: '*',
      capabilities: '*', resourceRefs: '*', environments: '*',
    });
    expect(
      await evaluatePolicyKernel(
        { ...rawRequest, ...overrides },
        kernelDeps(bundle([everything])),
      ),
    ).toMatchObject({ decision: 'DENY', reasonCode: code });
  });

  it('denies when the clock, id source or lifetime is unusable', async () => {
    const badClock: Clock = { now: () => new Date(NaN), isoNow: () => '' };
    for (const overrides of [
      { clock: badClock },
      { newDecisionId: () => 'nope' },
      { newDecisionId: () => { throw new Error('no ids'); } },
      { decisionTtlMs: 0 },
      { decisionTtlMs: NaN },
      { decisionTtlMs: Infinity },
    ]) {
      const decision = await evaluatePolicyKernel(request, kernelDeps(bundle(), overrides));
      expect(decision).toMatchObject({ decision: 'DENY', reasonCode: 'kernel_misconfigured' });
      expect(KernelDecision.safeParse(decision).success).toBe(true);
    }
  });

  it('counts time spent waiting for the policy', async () => {
    const clock = new ManualClock(NOW);
    const lookupPolicy = () => { clock.advance(3_600_000); return bundle(); };
    expect(
      await evaluatePolicyKernel(request, kernelDeps(undefined, { clock, lookupPolicy })),
    ).toMatchObject({ decision: 'DENY', reasonCode: 'stale_identity' });
  });

  it('never outlives the policy or the actor verification', async () => {
    const soon = '2026-06-01T12:00:10.000Z';
    const byPolicy = await evaluatePolicyKernel(
      request, kernelDeps(bundle([rule()], { expiresAt: soon })),
    );
    const byActor = await evaluatePolicyKernel(
      { ...rawRequest, actor: { ...rawRequest.actor, expiresAt: soon } }, kernelDeps(),
    );
    expect([byPolicy.expiresAt, byActor.expiresAt]).toEqual([soon, soon]);
  });

  it('permits only the exact request, only until expiry', async () => {
    const decision = await evaluatePolicyKernel(request, kernelDeps());
    const at = (iso: string) => new ManualClock(iso);
    expect(kernelDecisionPermits(decision, request, at(NOW))).toBe(true);
    expect(kernelDecisionPermits(decision, request, at(decision.expiresAt))).toBe(false);
    expect(kernelDecisionPermits(decision, request, at(EARLIER))).toBe(false);
    expect(kernelDecisionPermits({ decision: 'ALLOW' }, request, at(NOW))).toBe(false);
    for (const change of [
      { capability: 'crm.delete' },
      { missionId: 'msn_2' },
      { resource: { ...rawRequest.resource, resourceRef: 'crm/contact/2' } },
      { resource: { ...rawRequest.resource, dataClasses: ['payroll'] } },
      { actor: { ...rawRequest.actor, actorRef: 'agt_other' } },
      { policyVersion: 'v2' },
    ]) {
      expect(
        kernelDecisionPermits(decision, { ...rawRequest, ...change }, at(NOW)),
      ).toBe(false);
    }
  });

  it('maps onto existing vocabularies without loosening', () => {
    expect(KERNEL_DECISIONS.map((d) => [d, toPolicyDecisionKind(d), toAuthorizationDecision(d)])).toEqual([
      ['ALLOW', 'ALLOW', 'allow'],
      ['DENY', 'DENY', 'deny'],
      ['REQUIRE_APPROVAL', 'REQUIRE_APPROVAL', 'gated'],
      ['REQUIRE_QUORUM', 'DENY', 'gated'],
      ['REQUIRE_ISOLATION', 'DENY', 'gated'],
      ['REQUIRE_REDACTION', 'DENY', 'gated'],
    ]);
  });
});
