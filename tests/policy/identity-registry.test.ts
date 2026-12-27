import { describe, it, expect } from 'vitest';
import {
  ManualClock,
  createAgentActor,
  evaluateIdentity,
  evaluatePolicyKernel,
  identityRecordFromAgentActor,
  IDENTITY_KINDS,
  type IdentityRegistryDeps,
} from '../../src/index.js';
import { AGENT, EARLIER, LATER, NOW, kernelDeps, rawRequest } from './sentinel-fixtures.js';

const HUMAN = 'act_sponsor';
const record = (overrides: Record<string, unknown> = {}) => ({
  identityRef: AGENT,
  kind: 'agent',
  sponsorRef: HUMAN,
  tenantId: 'tenant-a',
  environments: ['staging'],
  lifecycle: 'active',
  revocationState: 'active',
  registeredAt: EARLIER,
  lastVerifiedAt: EARLIER,
  expiresAt: LATER,
  ...overrides,
});
const human = (overrides: Record<string, unknown> = {}) =>
  record({ identityRef: HUMAN, kind: 'human', ...overrides });

const DAY = 86_400_000;
function deps(
  records: unknown[] = [record(), human()],
  overrides: Partial<IdentityRegistryDeps> = {},
): IdentityRegistryDeps {
  return {
    clock: new ManualClock(NOW),
    lookupIdentity: ({ identityRef }) =>
      records.find((r) => (r as { identityRef?: string }).identityRef === identityRef),
    maxVerificationAgeMs: DAY,
    ...overrides,
  };
}
const check = { authenticatedRef: AGENT, tenantId: 'tenant-a', environment: 'staging' };

describe('identity registry (AIO-167)', () => {
  it.each(IDENTITY_KINDS)('accepts a sponsored %s', async (kind) => {
    expect(
      await evaluateIdentity(check, deps([record({ kind }), human()])),
    ).toMatchObject({ allowed: true, actor: { actorKind: kind, actorRef: AGENT } });
  });

  it('feeds the kernel an actor it accepts', async () => {
    const result = await evaluateIdentity(check, deps());
    if (!result.allowed) throw new Error(result.reasonCode);
    const decision = await evaluatePolicyKernel(
      { ...rawRequest, actor: result.actor },
      kernelDeps(),
    );
    expect(decision.decision).toBe('ALLOW');
  });

  it.each([
    ['identity_revoked', { revocationState: 'revoked' }],
    ['identity_suspended', { revocationState: 'suspended' }],
    ['identity_inactive', { lifecycle: 'pending' }],
    ['identity_inactive', { lifecycle: 'retired' }],
    ['tenant_mismatch', { tenantId: 'tenant-b' }],
    ['environment_mismatch', { environments: ['development', 'production'] }],
    ['stale_identity', { expiresAt: NOW }],
    ['stale_identity', { lastVerifiedAt: LATER, expiresAt: '2026-07-01T00:00:00.000Z' }],
    ['stale_identity', { registeredAt: LATER }],
    ['orphaned_identity', { sponsorRef: undefined }],
    ['orphaned_identity', { sponsorRef: 'act_nobody' }],
    ['orphaned_identity', { sponsorRef: AGENT }],
    ['malformed_identity', { revocationState: 'paused' }],
    ['malformed_identity', { revocationState: undefined }],
    ['malformed_identity', { environments: [] }],
    ['malformed_identity', { role: 'admin' }],
  ])('denies %s', async (reasonCode, overrides) => {
    expect(
      await evaluateIdentity(check, deps([record(overrides), human()])),
    ).toMatchObject({ allowed: false, reasonCode });
  });

  it.each([
    ['revoked', { revocationState: 'revoked' }],
    ['retired', { lifecycle: 'retired' }],
    ['expired', { expiresAt: NOW }],
    ['in another tenant', { tenantId: 'tenant-b' }],
    ['not human', { kind: 'service' }],
  ])('orphans an identity whose sponsor is %s', async (_name, overrides) => {
    expect(
      await evaluateIdentity(check, deps([record(), human(overrides)])),
    ).toMatchObject({ allowed: false, reasonCode: 'orphaned_identity' });
  });

  it('goes stale once verification is too old, and says so in the actor', async () => {
    const hour = 3_600_000;
    expect(
      await evaluateIdentity(check, deps(undefined, { maxVerificationAgeMs: hour })),
    ).toMatchObject({ allowed: false, reasonCode: 'stale_identity' });
    expect(
      await evaluateIdentity(check, deps(undefined, { maxVerificationAgeMs: hour + 1000 })),
    ).toMatchObject({ allowed: true, actor: { expiresAt: '2026-06-01T12:00:01.000Z' } });
  });

  it('lets a human, and only a human, sponsor themselves', async () => {
    expect(
      await evaluateIdentity(
        { ...check, authenticatedRef: HUMAN },
        deps([human({ sponsorRef: HUMAN })]),
      ),
    ).toMatchObject({ allowed: true });
  });

  it('denies a failed, empty or mismatched registry read', async () => {
    const cases: [string, IdentityRegistryDeps['lookupIdentity']][] = [
      ['registry_unavailable', () => Promise.reject(new Error('down'))],
      ['unknown_identity', () => null],
      ['malformed_identity', () => human()],
      ['registry_unavailable', ({ identityRef }) => {
        if (identityRef === HUMAN) throw new Error('down');
        return record();
      }],
    ];
    for (const [reasonCode, lookupIdentity] of cases) {
      expect(
        await evaluateIdentity(check, deps([], { lookupIdentity })),
      ).toMatchObject({ allowed: false, reasonCode });
    }
  });

  it('denies missing or malformed input and configuration', async () => {
    expect(await evaluateIdentity(undefined, deps())).toMatchObject({ reasonCode: 'missing_identity' });
    expect(await evaluateIdentity({ ...check, authenticatedRef: '' }, deps())).toMatchObject({ reasonCode: 'missing_identity' });
    expect(await evaluateIdentity({ ...check, environment: 'prod' }, deps())).toMatchObject({ reasonCode: 'malformed_request' });
    for (const overrides of [
      { maxVerificationAgeMs: NaN },
      { clock: { now: () => new Date(NaN), isoNow: () => '' } },
    ]) {
      expect(await evaluateIdentity(check, deps(undefined, overrides))).toMatchObject({
        allowed: false,
        reasonCode: 'registry_misconfigured',
      });
    }
  });

  it('projects an AgentActor, carrying its revocation state', () => {
    const agent = createAgentActor({
      name: 'Writer', purpose: 'p', owner: 'Ops team', domain: 'revenue', role: 'writer',
      agentId: 'agt_1', tenantId: 'tenant-a', environment: 'staging', revocationState: 'suspended',
    });
    const input = {
      sponsorRef: HUMAN, lifecycle: 'active' as const,
      registeredAt: EARLIER, lastVerifiedAt: EARLIER, expiresAt: LATER,
    };
    expect(identityRecordFromAgentActor(agent, input)).toEqual(
      record({ revocationState: 'suspended' }),
    );
    expect(() =>
      identityRecordFromAgentActor({ ...agent, environment: undefined }, input),
    ).toThrow();
  });
});
