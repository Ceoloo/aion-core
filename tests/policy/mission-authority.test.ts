import { describe, it, expect } from 'vitest';
import {
  AuthorityId,
  ManualClock,
  MissionAuthority,
  attenuateAuthority,
  capability,
  createMission,
  createRootAuthority,
  delegateMissionAuthority,
  evaluateMissionAuthority,
  missionAuthoritySubsumes,
  type DelegateMissionInput,
  type DelegatedAuthority,
  type MissionAuthorityDeps,
} from '../../src/index.js';
import { AGENT, EARLIER, LATER, NOW, rawRequest } from './sentinel-fixtures.js';

const CHILD = 'agent://aion/revenue/helper/agt_2';
const id = (v: string) => AuthorityId.parse(v);

const sponsor = createRootAuthority({
  authorityId: id('auth_sponsor'),
  subject: { kind: 'human', ref: 'act_sponsor' },
  tenantId: 'tenant-a',
  grantReason: 'test',
  capabilities: [capability('crm.write'), capability('crm.read')],
  dataScopes: ['crm.contacts', 'crm.notes'],
  maxRiskLevel: 'R2',
  budget: 100,
  createdAt: EARLIER,
});
const root = MissionAuthority.parse({
  missionId: 'msn_1',
  sponsorRef: 'act_sponsor',
  environment: 'staging',
  resourceRefs: ['crm/contact/1', 'crm/contact/2'],
  startsAt: EARLIER,
  delegationDepth: 0,
  maxDelegationDepth: 1,
  approval: { required: false },
  delegation: attenuateAuthority(sponsor, {
    authorityId: id('auth_root'),
    subject: { kind: 'orchestrator', ref: AGENT },
    grantReason: 'test',
    dataScopes: ['crm.contacts'],
    budget: 50,
    expiresAt: LATER,
    createdAt: EARLIER,
  }),
});

const childInput: DelegateMissionInput = {
  authorityId: id('auth_child'),
  createdAt: EARLIER,
  subject: { kind: 'sub-agent', ref: CHILD },
  grantReason: 'test',
  resourceRefs: ['crm/contact/1'],
  capabilities: [capability('crm.write')],
  budget: 10,
};
function delegated(input: Partial<DelegateMissionInput> = {}, parent = root) {
  const result = delegateMissionAuthority(parent, { ...childInput, ...input });
  if (!result.allowed) throw new Error(result.reasonCode);
  return result.authority;
}
const child = delegated();

/** Edit a record the way tampering or a buggy writer would: past the builder. */
function edit(
  base: MissionAuthority,
  top: Record<string, unknown> = {},
  delegation: Record<string, unknown> = {},
) {
  return { ...base, ...top, delegation: { ...base.delegation, ...delegation } };
}

const mission = createMission({
  missionId: 'msn_1', name: 'm', owner: 'o', objective: 'x', createdAt: EARLIER,
});

function deps(
  over: Partial<MissionAuthorityDeps> & {
    links?: { delegation: { authorityId: string } }[];
    sponsorRecord?: unknown;
    spend?: Record<string, number>;
  } = {},
): MissionAuthorityDeps {
  const { links = [root, child], sponsorRecord = sponsor, spend = {}, ...rest } = over;
  return {
    clock: new ManualClock(NOW),
    lookupMission: () => mission,
    lookupMissionAuthority: ({ authorityId }) =>
      links.find((l) => l.delegation.authorityId === authorityId),
    lookupSponsorAuthority: () => sponsorRecord,
    lookupSpend: ({ authorityId }) => spend[authorityId] ?? 0,
    verifyApproval: () => false,
    ...rest,
  };
}
const asRoot = {
  request: rawRequest,
  missionAuthorityId: 'auth_root',
  riskLevel: 'R1',
  estimatedCost: 5,
};
const asChild = {
  ...asRoot,
  missionAuthorityId: 'auth_child',
  request: { ...rawRequest, actor: { ...rawRequest.actor, actorRef: CHILD } },
};
const withRequest = (change: Record<string, unknown>) => ({
  ...asRoot, request: { ...rawRequest, ...change },
});

describe('mission authority (AIO-168)', () => {
  it('allows the mission agent and an authorized child', async () => {
    expect(await evaluateMissionAuthority(asRoot, deps())).toMatchObject({
      allowed: true, expiresAt: LATER, authority: { delegationDepth: 0 },
    });
    expect(await evaluateMissionAuthority(asChild, deps())).toMatchObject({
      allowed: true, authority: { delegationDepth: 1 },
    });
  });

  it('requires a finite budget, an expiry and at least one capability', () => {
    for (const bad of [
      { budget: undefined }, { budget: Infinity }, { expiresAt: undefined },
      { expiresAt: EARLIER }, { capabilities: [] }, { status: undefined },
      { parentAuthorityId: undefined }, { subject: { kind: 'tool', ref: 'tool_1' } },
      { companyID: 'typo' },
    ]) {
      expect(MissionAuthority.safeParse(edit(root, {}, bad)).success).toBe(false);
    }
    expect(MissionAuthority.safeParse(edit(root, { resourceRefs: ['*'] })).success).toBe(false);
  });

  it.each([
    ['capability_out_of_scope', withRequest({ capability: 'crm.delete' })],
    ['resource_out_of_scope', withRequest({ resource: { ...rawRequest.resource, resourceRef: 'crm/contact/3' } })],
    ['data_class_out_of_scope', withRequest({ resource: { ...rawRequest.resource, dataClasses: ['crm.contacts', 'crm.notes'] } })],
    ['environment_mismatch', withRequest({ environment: 'production', actor: { ...rawRequest.actor, environment: 'production' } })],
    ['tenant_mismatch', withRequest({ resource: { ...rawRequest.resource, tenantId: 'tenant-b' } })],
    ['tenant_mismatch', withRequest({ tenantId: 'tenant-b', actor: { ...rawRequest.actor, tenantId: 'tenant-b' }, resource: { ...rawRequest.resource, tenantId: 'tenant-b' } })],
    ['mission_mismatch', withRequest({ missionId: 'msn_2' })],
    ['actor_mismatch', withRequest({ actor: { ...rawRequest.actor, actorRef: CHILD } })],
    ['actor_mismatch', withRequest({ actor: { ...rawRequest.actor, actorKind: 'human' } })],
    ['stale_identity', withRequest({ actor: { ...rawRequest.actor, expiresAt: NOW } })],
    ['risk_exceeded', { ...asRoot, riskLevel: 'R3' }],
    ['tool_out_of_scope', { ...asRoot, toolId: 'tool_x' }],
    ['unknown_authority', { ...asRoot, missionAuthorityId: 'auth_none' }],
    ['malformed_request', { ...asRoot, estimatedCost: -1 }],
    ['malformed_request', { ...asRoot, estimatedCost: undefined }],
    ['malformed_request', undefined],
  ])('denies %s', async (reasonCode, input) => {
    expect(await evaluateMissionAuthority(input, deps())).toMatchObject({
      allowed: false, reasonCode,
    });
  });

  it('confines a company-scoped mission, including when none is named', async () => {
    const d = deps({ links: [edit(root, {}, { companyId: 'co-1' })] });
    expect(await evaluateMissionAuthority(asRoot, d)).toMatchObject({ reasonCode: 'company_out_of_scope' });
    expect(await evaluateMissionAuthority({ ...asRoot, companyId: 'co-1' }, d)).toMatchObject({ allowed: true });
  });

  it('denies before the start and from the expiry instant on', async () => {
    const at = (clock: string, links = [root]) =>
      evaluateMissionAuthority(
        withRequest({ actor: { ...rawRequest.actor, verifiedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z' } }),
        deps({ clock: new ManualClock(clock), links }),
      );
    expect(await at('2026-06-01T10:59:59.999Z')).toMatchObject({ reasonCode: 'mission_not_started' });
    expect(await at('2026-06-01T12:59:59.999Z')).toMatchObject({ allowed: true });
    expect(await at(LATER)).toMatchObject({ reasonCode: 'mission_expired' });
  });

  it('stops descendants when any ancestor is revoked', async () => {
    const revoked = { status: 'revoked' };
    for (const d of [
      deps({ links: [root, edit(child, {}, revoked)] }),
      deps({ links: [edit(root, {}, revoked), child] }),
      deps({ sponsorRecord: { ...sponsor, ...revoked } }),
    ]) {
      expect(await evaluateMissionAuthority(asChild, d)).toMatchObject({ reasonCode: 'authority_revoked' });
    }
    expect(
      await evaluateMissionAuthority(asChild, deps({ sponsorRecord: { ...sponsor, expiresAt: NOW } })),
    ).toMatchObject({ reasonCode: 'mission_expired' });
  });

  it('refuses a mission that is not active', async () => {
    for (const status of ['draft', 'paused', 'completed', 'cancelled']) {
      expect(
        await evaluateMissionAuthority(asRoot, deps({ lookupMission: () => ({ ...mission, status }) })),
      ).toMatchObject({ reasonCode: 'mission_inactive' });
    }
  });

  it.each([
    ['capability', {}, { capabilities: ['crm.write', 'crm.delete'] }],
    ['tool', {}, { tools: ['tool_x'] }],
    ['data scope', {}, { dataScopes: ['crm.notes'] }],
    ['budget', {}, { budget: 51 }],
    ['risk', {}, { maxRiskLevel: 'R3' }],
    ['expiry', {}, { expiresAt: '2026-06-01T14:00:00.000Z' }],
    ['tenant', {}, { tenantId: 'tenant-b' }],
    ['principal chain', {}, { principalChain: [{ kind: 'sub-agent', ref: CHILD }] }],
    ['parent', {}, { parentAuthorityId: 'auth_other' }],
    ['resource', { resourceRefs: ['crm/contact/3'] }, {}],
    ['environment', { environment: 'production' }, {}],
    ['mission', { missionId: 'msn_2' }, {}],
    ['sponsor', { sponsorRef: 'act_other' }, {}],
    ['start', { startsAt: '2026-06-01T10:00:00.000Z' }, {}],
    ['depth', { delegationDepth: 2, maxDelegationDepth: 2 }, {}],
    ['depth limit', { maxDelegationDepth: 2 }, {}],
  ])('a child may not widen its %s', (_name, top, delegation) => {
    const widened = MissionAuthority.parse(edit(child, top, delegation));
    expect(missionAuthoritySubsumes(root, child).ok).toBe(true);
    expect(missionAuthoritySubsumes(root, widened).ok).toBe(false);
  });

  it('denies a stored escalation, from the parent or from the sponsor', async () => {
    const caps = { capabilities: ['crm.write', 'crm.delete'] };
    expect(
      await evaluateMissionAuthority(asChild, deps({ links: [root, edit(child, {}, caps)] })),
    ).toMatchObject({ reasonCode: 'authority_escalation' });
    expect(
      await evaluateMissionAuthority(asRoot, deps({ links: [edit(root, {}, caps)] })),
    ).toMatchObject({ reasonCode: 'authority_escalation' });
  });

  it('refuses unauthorized child delegation', async () => {
    expect(delegateMissionAuthority(child, { ...childInput, authorityId: id('auth_g') })).toMatchObject({
      allowed: false, reasonCode: 'unauthorized_delegation',
    });
    const noDelegation = edit(root, { maxDelegationDepth: 0 });
    expect(
      await evaluateMissionAuthority(asChild, deps({ links: [noDelegation, child] })),
    ).toMatchObject({ allowed: false, reasonCode: 'authority_escalation' });
    // A child passing itself off as the sponsor's direct agent.
    expect(
      await evaluateMissionAuthority(asChild, deps({ links: [root, edit(child, { delegationDepth: 0 })] })),
    ).toMatchObject({ allowed: false });
    // Self-parenting cannot loop.
    expect(
      await evaluateMissionAuthority(asChild, deps({ links: [edit(child, {}, { parentAuthorityId: 'auth_child' })] })),
    ).toMatchObject({ reasonCode: 'unauthorized_delegation' });
  });

  it('requires the sponsor authority to be the named human, at the root', async () => {
    const bad: Partial<Record<keyof DelegatedAuthority, unknown>>[] = [
      { subject: { kind: 'human', ref: 'act_other' }, principalChain: [{ kind: 'human', ref: 'act_other' }] },
      { subject: { kind: 'orchestrator', ref: 'act_sponsor' }, principalChain: [{ kind: 'orchestrator', ref: 'act_sponsor' }] },
      { parentAuthorityId: 'auth_above' },
    ];
    for (const change of bad) {
      expect(
        await evaluateMissionAuthority(asRoot, deps({ sponsorRecord: { ...sponsor, ...change } })),
      ).toMatchObject({ reasonCode: 'unauthorized_delegation' });
    }
  });

  it('narrows an over-broad delegation and refuses an empty one', () => {
    const narrowed = delegated({
      capabilities: [capability('crm.write'), capability('crm.delete')],
      resourceRefs: ['crm/contact/1', 'crm/contact/9'],
      budget: 999, maxRiskLevel: 'R3', maxDelegationDepth: 8,
      startsAt: '2026-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z',
    });
    expect(narrowed).toMatchObject({
      resourceRefs: ['crm/contact/1'], maxDelegationDepth: 1, startsAt: EARLIER,
      delegation: { capabilities: ['crm.write'], budget: 50, maxRiskLevel: 'R2', expiresAt: LATER },
    });
    for (const input of [
      { resourceRefs: ['crm/contact/9'] },
      { capabilities: [capability('crm.delete')] },
      { subject: { kind: 'human' as const, ref: 'act_x' } },
    ]) {
      expect(delegateMissionAuthority(root, { ...childInput, ...input })).toMatchObject({
        allowed: false, reasonCode: 'malformed_authority',
      });
    }
  });

  it('enforces budget at every level, counting recorded spend', async () => {
    const run = (input: unknown, spend: Record<string, number>) =>
      evaluateMissionAuthority(input, deps({ spend }));
    expect(await run(asChild, { auth_child: 5 })).toMatchObject({ allowed: true });
    expect(await run(asChild, { auth_child: 5.01 })).toMatchObject({ reasonCode: 'budget_exceeded' });
    expect(await run(asChild, { auth_root: 46 })).toMatchObject({ reasonCode: 'budget_exceeded' });
    expect(await run(asChild, { auth_sponsor: 96 })).toMatchObject({ reasonCode: 'budget_exceeded' });
  });

  it('denies unknown spend', async () => {
    for (const lookupSpend of [
      () => undefined, () => NaN, () => -1, () => '0', () => { throw new Error('down'); },
    ]) {
      expect(await evaluateMissionAuthority(asRoot, deps({ lookupSpend }))).toMatchObject({
        reasonCode: 'spend_unavailable',
      });
    }
  });

  it('needs a verified approval on every link that requires one', async () => {
    const needs = edit(root, { approval: { required: true, approvalId: 'apr_1' } });
    const run = (link: typeof needs, verifyApproval: () => unknown) =>
      evaluateMissionAuthority(asChild, deps({ links: [link, child], verifyApproval }));
    expect(await run(needs, () => Promise.resolve(true))).toMatchObject({ allowed: true });
    for (const answer of [() => false, () => 'true', () => undefined, () => { throw new Error(); }]) {
      expect(await run(needs, answer)).toMatchObject({ reasonCode: 'approval_missing' });
    }
    expect(
      await run(edit(root, { approval: { required: true } }) as typeof needs, () => true),
    ).toMatchObject({ reasonCode: 'approval_missing' });
  });

  it('denies unavailable, swapped or malformed records and a broken clock', async () => {
    const down = () => Promise.reject(new Error('down'));
    const cases: [string, MissionAuthorityDeps][] = [
      ['authority_unavailable', deps({ lookupMission: down })],
      ['authority_unavailable', deps({ lookupMissionAuthority: down })],
      ['authority_unavailable', deps({ lookupSponsorAuthority: down })],
      ['malformed_authority', deps({ lookupMissionAuthority: () => child })],
      ['malformed_authority', deps({ links: [edit(root, { admin: true })] })],
      ['clock_unavailable', deps({ clock: { now: () => new Date(NaN), isoNow: () => '' } })],
    ];
    for (const [reasonCode, d] of cases) {
      expect(await evaluateMissionAuthority(asRoot, d)).toMatchObject({ allowed: false, reasonCode });
    }
  });
});
