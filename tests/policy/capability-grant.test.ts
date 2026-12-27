import { describe, it, expect } from 'vitest';
import {
  CapabilityGrantDecision,
  CapabilityGrantRevocation,
  ManualClock,
  evaluateCapabilityGrant,
  revokeCapabilityGrant,
  type CapabilityGrantDeps,
  type RevokeCapabilityGrantDeps,
} from '../../src/index.js';
import { AGENT, EARLIER, LATER, NOW, bundle, kernelDeps, rawRequest, rule } from './sentinel-fixtures.js';

const SOON = '2026-06-01T12:00:30.000Z';
const grant = (overrides: Record<string, unknown> = {}) => ({
  grantId: 'cgr_1',
  actorKind: 'agent',
  actorRef: AGENT,
  tenantId: 'tenant-a',
  missionId: 'msn_1',
  missionAuthorityId: 'auth_root',
  capability: 'crm.write',
  resourceRef: 'crm/contact/1',
  environment: 'staging',
  policyVersion: 'v1',
  obligations: [],
  issuedAt: EARLIER,
  expiresAt: SOON,
  ...overrides,
});
const use = { request: rawRequest, grantId: 'cgr_1', executionId: 'exe_1' };
function deps(overrides: Partial<CapabilityGrantDeps> = {}): CapabilityGrantDeps {
  return {
    kernel: kernelDeps(),
    lookupGrant: () => grant(),
    lookupRevocation: () => null,
    lookupUse: () => null,
    ...overrides,
  };
}
const down = () => Promise.reject(new Error('down'));

describe('capability grants (AIO-170)', () => {
  it('allows an exact, current grant that policy also allows', async () => {
    const decision = await evaluateCapabilityGrant(use, deps());
    expect(decision).toMatchObject({
      decision: 'ALLOW', reasonCode: 'granted', kernelDecisionId: 'pdec_1', expiresAt: SOON,
    });
    expect(CapabilityGrantDecision.parse(decision)).toEqual(decision);
  });

  it('never overrides an explicit deny, a default deny or a missing policy', async () => {
    for (const policy of [
      bundle([rule(), rule({ ruleId: 'no', effect: 'DENY' })]),
      bundle([]),
      null,
    ]) {
      expect(
        await evaluateCapabilityGrant(use, deps({ kernel: kernelDeps(policy) })),
      ).toMatchObject({ decision: 'DENY', reasonCode: 'policy_denied', expiresAt: null });
    }
  });

  it('adds its obligations to the policy ones and never drops either', async () => {
    const kernel = kernelDeps(
      bundle([rule({ effect: 'REQUIRE_REDACTION', obligation: { kind: 'redaction', dataClasses: ['pii'] } })]),
    );
    const lookupGrant = () => grant({ obligations: [{ kind: 'approval' }] });
    expect(await evaluateCapabilityGrant(use, deps({ kernel }))).toMatchObject({ decision: 'REQUIRE_REDACTION' });
    expect(await evaluateCapabilityGrant(use, deps({ lookupGrant }))).toMatchObject({ decision: 'REQUIRE_APPROVAL' });
    const both = await evaluateCapabilityGrant(use, deps({ kernel, lookupGrant }));
    expect(both.obligations.map((o) => o.kind)).toEqual(['approval', 'redaction']);
  });

  it.each([
    ['stale_grant', { expiresAt: NOW }],
    ['stale_grant', { issuedAt: '2026-06-01T12:00:01.000Z' }],
    ['stale_grant', { policyVersion: 'v0' }],
    ['scope_mismatch', { resourceRef: 'crm/contact/2' }],
    ['scope_mismatch', { capability: 'crm.read' }],
    ['scope_mismatch', { missionId: 'msn_2' }],
    ['scope_mismatch', { environment: 'production' }],
    ['scope_mismatch', { actorRef: 'agt_other' }],
    ['scope_mismatch', { actorKind: 'service' }],
    ['tenant_mismatch', { tenantId: 'tenant-b' }],
    ['malformed_grant', { grantId: 'cgr_2' }],
    ['malformed_grant', { resourceRef: '*' }],
    ['malformed_grant', { expiresAt: undefined }],
    ['malformed_grant', { scope: 'all' }],
  ])('denies %s', async (reasonCode, overrides) => {
    expect(
      await evaluateCapabilityGrant(use, deps({ lookupGrant: () => grant(overrides) })),
    ).toMatchObject({ decision: 'DENY', reasonCode, obligations: [] });
  });

  it('denies a revoked grant, even when the receipt is unreadable', async () => {
    for (const receipt of [{ revocationId: 'cgrv_1' }, {}, false, '']) {
      expect(
        await evaluateCapabilityGrant(use, deps({ lookupRevocation: () => receipt })),
      ).toMatchObject({ decision: 'DENY', reasonCode: 'grant_revoked' });
    }
  });

  it('denies a duplicate execution but not a different one', async () => {
    const lookupUse: CapabilityGrantDeps['lookupUse'] = ({ executionId }) =>
      executionId === 'exe_1' ? { usedAt: EARLIER } : null;
    expect(await evaluateCapabilityGrant(use, deps({ lookupUse }))).toMatchObject({ reasonCode: 'duplicate_execution' });
    expect(
      await evaluateCapabilityGrant({ ...use, executionId: 'exe_2' }, deps({ lookupUse })),
    ).toMatchObject({ decision: 'ALLOW' });
  });

  it('denies whenever a fact cannot be confirmed', async () => {
    const cases: [string, Partial<CapabilityGrantDeps>][] = [
      ['grant_unavailable', { lookupGrant: down }],
      ['unknown_grant', { lookupGrant: () => null }],
      ['revocation_unavailable', { lookupRevocation: down }],
      ['revocation_unavailable', { lookupRevocation: () => undefined }],
      ['use_unavailable', { lookupUse: down }],
      ['use_unavailable', { lookupUse: () => undefined }],
    ];
    for (const [reasonCode, overrides] of cases) {
      expect(await evaluateCapabilityGrant(use, deps(overrides))).toMatchObject({ decision: 'DENY', reasonCode });
    }
    for (const input of [undefined, { ...use, executionId: undefined }, { ...use, force: true }]) {
      expect(await evaluateCapabilityGrant(input, deps())).toMatchObject({ decision: 'DENY', reasonCode: 'malformed_request' });
    }
  });

  it('denies when the grant or the policy decision lapses during lookups', async () => {
    for (const [expiresAt, reasonCode] of [[SOON, 'stale_grant'], [LATER, 'policy_denied']]) {
      const clock = new ManualClock(NOW);
      const lookupRevocation = () => { clock.advance(60_000); return null; };
      expect(
        await evaluateCapabilityGrant(use, deps({
          kernel: kernelDeps(bundle(), { clock }),
          lookupGrant: () => grant({ expiresAt }),
          lookupRevocation,
        })),
      ).toMatchObject({ decision: 'DENY', reasonCode });
    }
  });
});

describe('capability grant revocation (AIO-170)', () => {
  const command = { grantId: 'cgr_1', tenantId: 'tenant-a', revokedBy: rawRequest.actor, reason: 'contain' };
  function store(overrides: Partial<RevokeCapabilityGrantDeps> = {}) {
    let saved: unknown = null;
    let minted = 0;
    const d: RevokeCapabilityGrantDeps = {
      clock: new ManualClock(NOW),
      newRevocationId: () => `cgrv_${++minted}`,
      lookupGrant: () => grant(),
      lookupRevocation: () => saved,
      ...overrides,
    };
    return { d, save: (v: unknown) => { saved = v; }, read: () => saved };
  }

  it('is idempotent: the first receipt stands, and the grant stops working', async () => {
    const clock = new ManualClock(NOW);
    const s = store({ clock });
    const first = await revokeCapabilityGrant(command, s.d);
    if (!first.allowed) throw new Error(first.reasonCode);
    expect(first.replayed).toBe(false);
    expect(CapabilityGrantRevocation.parse(first.receipt)).toEqual({
      revocationId: 'cgrv_1', grantId: 'cgr_1', tenantId: 'tenant-a',
      revokedByKind: 'agent', revokedByRef: AGENT, reason: 'contain', revokedAt: NOW,
    });
    s.save(first.receipt);
    clock.advance(1000);
    expect(await revokeCapabilityGrant({ ...command, reason: 'again' }, s.d)).toEqual({
      allowed: true, replayed: true, receipt: first.receipt,
    });
    expect(
      await evaluateCapabilityGrant(use, deps({ lookupRevocation: s.read })),
    ).toMatchObject({ reasonCode: 'grant_revoked' });
  });

  it('can revoke an expired grant', async () => {
    const { d } = store({ lookupGrant: () => grant({ expiresAt: NOW }) });
    expect(await revokeCapabilityGrant(command, d)).toMatchObject({ allowed: true });
  });

  it('refuses a cross-tenant, stale or malformed revocation', async () => {
    const actor = rawRequest.actor;
    const cases: [string, unknown, Partial<RevokeCapabilityGrantDeps>][] = [
      ['tenant_mismatch', { ...command, revokedBy: { ...actor, tenantId: 'tenant-b' } }, {}],
      ['tenant_mismatch', command, { lookupGrant: () => grant({ tenantId: 'tenant-b' }) }],
      ['stale_identity', { ...command, revokedBy: { ...actor, expiresAt: NOW } }, {}],
      ['malformed_request', { ...command, revokedBy: undefined }, {}],
      ['malformed_request', { ...command, reason: '' }, {}],
      ['unknown_grant', command, { lookupGrant: () => null }],
      ['grant_unavailable', command, { lookupGrant: down }],
      ['revocation_unavailable', command, { lookupRevocation: down }],
      ['revocation_unavailable', command, { lookupRevocation: () => undefined }],
      ['malformed_revocation', command, { lookupRevocation: () => ({}) }],
      ['revocation_misconfigured', command, { newRevocationId: () => 'x' }],
      ['revocation_misconfigured', command, { clock: { now: () => new Date(NaN), isoNow: () => '' } }],
    ];
    for (const [reasonCode, input, overrides] of cases) {
      expect(await revokeCapabilityGrant(input, store(overrides).d)).toMatchObject({ allowed: false, reasonCode });
    }
  });
});
