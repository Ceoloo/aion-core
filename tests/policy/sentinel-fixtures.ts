import {
  ManualClock,
  type KernelPolicyBundle,
  type KernelPolicyRule,
  type KernelRequest,
  type PolicyKernelDeps,
} from '../../src/index.js';

/** Synthetic fixtures shared by the Sentinel authority tests. */
export const NOW = '2026-06-01T12:00:00.000Z';
export const EARLIER = '2026-06-01T11:00:00.000Z';
export const LATER = '2026-06-01T13:00:00.000Z';
export const AGENT = 'agent://aion/revenue/writer/agt_1';

export const rawRequest = {
  actor: {
    actorKind: 'agent',
    actorRef: AGENT,
    tenantId: 'tenant-a',
    environment: 'staging',
    verifiedAt: EARLIER,
    expiresAt: LATER,
  },
  tenantId: 'tenant-a',
  missionId: 'msn_1',
  capability: 'crm.write',
  resource: {
    resourceRef: 'crm/contact/1',
    tenantId: 'tenant-a',
    dataClasses: ['crm.contacts'],
  },
  environment: 'staging',
  policyVersion: 'v1',
};
export const request = rawRequest as unknown as KernelRequest;

export function rule(overrides: Record<string, unknown> = {}): KernelPolicyRule {
  return {
    ruleId: 'allow-write',
    effect: 'ALLOW',
    tenants: ['tenant-a'],
    actorRefs: [AGENT],
    actorKinds: ['agent'],
    missionIds: ['msn_1'],
    capabilities: ['crm.write'],
    resourceRefs: ['crm/contact/1'],
    environments: ['staging'],
    ...overrides,
  } as KernelPolicyRule;
}

export function bundle(
  rules: KernelPolicyRule[] = [rule()],
  overrides: Partial<KernelPolicyBundle> = {},
): KernelPolicyBundle {
  return {
    policyId: 'test.policy',
    version: 'v1',
    effectiveAt: EARLIER,
    expiresAt: LATER,
    rules,
    ...overrides,
  };
}

export function kernelDeps(
  policy: unknown = bundle(),
  overrides: Partial<PolicyKernelDeps> = {},
): PolicyKernelDeps {
  return {
    clock: new ManualClock(NOW),
    newDecisionId: () => 'pdec_1',
    lookupPolicy: () => policy,
    decisionTtlMs: 60_000,
    ...overrides,
  };
}
