import { describe, it, expect } from 'vitest';
import {
  BACKEND_KINDS,
  INFERENCE_CLASSES,
  MODEL_ROLES,
  ModelRouteDecision,
  ValidationError,
  capability,
  classifyInference,
  newActorId,
  newCorrelationId,
  newRouteDecisionId,
  routeModel,
  type ModelBackend,
  type ModelRouteRequest,
  type ModelRoutingPolicy,
  type RouteModelInput,
} from '../../src/index.js';

const NOW = '2026-01-01T00:00:00.000Z';
const CAP = capability('reason.context');
const actorId = newActorId();
const traceId = newCorrelationId();

const backend = (patch: Partial<ModelBackend> = {}): ModelBackend => ({
  backendId: 'local-1',
  backendKind: 'local',
  providerName: 'local',
  model: 'open-weights',
  capabilities: [CAP],
  tenantIds: ['tenant-a'],
  enabled: true,
  maxInputTokens: 8000,
  maxOutputTokens: 2000,
  operations: ['generate'],
  pricing: { inputUnitsPer1k: 1, outputUnitsPer1k: 1 },
  typicalLatencyMs: 500,
  ...patch,
});
const DEAR = { inputUnitsPer1k: 5, outputUnitsPer1k: 5 };
const LOCAL = backend();
const PRIVATE = backend({ backendId: 'private-1', backendKind: 'aion_private' });
const PUBLIC = backend({
  backendId: 'public-1',
  backendKind: 'public_frontier',
  providerName: 'public-gateway',
  pricing: { inputUnitsPer1k: 0, outputUnitsPer1k: 0 },
  typicalLatencyMs: 1,
});
const RULES = backend({ backendId: 'rules-1', backendKind: 'deterministic' });

const request = (patch: Partial<ModelRouteRequest> = {}): ModelRouteRequest => ({
  traceId,
  tenantId: 'tenant-a',
  actorId,
  capability: CAP,
  operation: 'generate',
  inferenceClass: 'proprietary',
  contextTenantIds: [],
  inputTokens: 1000,
  maxTokens: 1000,
  budgetUnits: 10,
  deadlineAt: '2026-01-01T00:01:00.000Z',
  ...patch,
});
const CLEARED = {
  inferenceClass: 'non_proprietary',
  scrubProfile: 'scrub-v1',
  proprietaryContextAttached: false,
} as const;

const policy = (
  patch: Partial<ModelRoutingPolicy> = {},
  rule: Partial<ModelRoutingPolicy['rules'][number]> = {},
): ModelRoutingPolicy => ({
  policyVersion: 'route-v1',
  tenantId: 'tenant-a',
  approvedScrubProfiles: ['scrub-v1'],
  allowPublicFallback: false,
  rules: [
    {
      capability: CAP,
      maxCostUnits: 100,
      allowDeterministic: false,
      allowUnpriced: false,
      publicProviders: ['public-gateway'],
      ...rule,
    },
  ],
  ...patch,
});

const route = (patch: Partial<RouteModelInput> = {}): ModelRouteDecision =>
  routeModel({
    request: request(),
    principal: { tenantId: 'tenant-a', actorId },
    policy: policy(),
    registry: [LOCAL, PRIVATE, PUBLIC],
    decisionId: newRouteDecisionId(),
    now: NOW,
    ...patch,
  });

describe('contract', () => {
  it('uses the ADR-017 names', () => {
    expect([...INFERENCE_CLASSES]).toEqual(['proprietary', 'non_proprietary', 'unknown']);
    expect([...BACKEND_KINDS]).toEqual([
      'local',
      'aion_private',
      'deterministic',
      'public_frontier',
      'denied',
    ]);
  });

  it('cannot represent proprietary or unknown content on a public backend', () => {
    const ok = route({ request: request(CLEARED), registry: [PUBLIC] });
    expect(ok.backendKind).toBe('public_frontier');
    for (const inferenceClass of ['proprietary', 'unknown']) {
      expect(ModelRouteDecision.safeParse({ ...ok, inferenceClass }).success).toBe(false);
    }
  });

  it('has no room for prompt text, and does not repeat a rejected value', () => {
    const sneaky = { ...request(), user: 'SECRET-PROMPT' };
    try {
      route({ request: sneaky });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      expect(JSON.stringify(err) + String(err)).not.toContain('SECRET-PROMPT');
    }
    expect(ModelRouteDecision.safeParse({ ...route(), user: 'x' }).success).toBe(false);
  });
});

describe('selection', () => {
  it('is deterministic and independent of registry order', () => {
    const decisionId = newRouteDecisionId();
    const a = route({ decisionId, registry: [LOCAL, PRIVATE, PUBLIC] });
    expect(route({ decisionId, registry: [PUBLIC, PRIVATE, LOCAL] })).toEqual(a);
    expect(a).toMatchObject({
      traceId,
      policyVersion: 'route-v1',
      backendId: 'local-1',
      rationaleCode: 'local_selected',
      costCeilingUnits: 10,
      estimatedCostUnits: 2,
      attempt: 1,
    });
  });

  it('prefers local even when a public backend is cheaper, faster and hinted', () => {
    const hinted = { ...PUBLIC, model: 'public-model' };
    const d = route({
      request: request({ ...CLEARED, preferredModel: 'public-model' }),
      registry: [hinted, LOCAL],
    });
    expect(d.backendKind).toBe('local');
  });

  it('uses the hint within one kind', () => {
    const other = backend({ backendId: 'local-2', model: 'other', pricing: DEAR });
    const d = route({
      request: request({ preferredModel: 'other' }),
      registry: [LOCAL, other],
    });
    expect(d.backendId).toBe('local-2');
  });

  it('uses the deterministic path only where the rule allows it', () => {
    expect(route({ registry: [RULES] }).denyReason).toBe('confidentiality_blocked');
    expect(
      route({ registry: [RULES], policy: policy({}, { allowDeterministic: true }) }).backendKind,
    ).toBe('deterministic');
  });
});

describe('classification fails closed', () => {
  it.each([undefined, 'unknown', 'public', 'PROPRIETARY', null])('denies class %s', (value) => {
    const d = route({ request: { ...request(), inferenceClass: value as never } });
    expect(d).toMatchObject({ backendKind: 'denied', denyReason: 'class_unknown' });
  });

  it.each([
    { scrubProfile: undefined },
    { scrubProfile: 'made-up' },
    { proprietaryContextAttached: undefined },
    { proprietaryContextAttached: true },
  ])('does not accept a non_proprietary claim with %o', (patch) => {
    const claim = { ...CLEARED, ...patch };
    expect(classifyInference(claim, ['scrub-v1'])).toBe('unknown');
    expect(route({ request: request(claim as never) }).denyReason).toBe('class_unknown');
  });
});

describe('confidentiality', () => {
  it('denies proprietary content when only a public backend exists', () => {
    const d = route({ registry: [PUBLIC], policy: policy({ allowPublicFallback: true }) });
    expect(d).toMatchObject({ backendKind: 'denied', denyReason: 'confidentiality_blocked' });
  });

  it('needs the public provider on the allowlist', () => {
    const args = { request: request(CLEARED), registry: [PUBLIC] };
    expect(route(args).rationaleCode).toBe('public_allowlisted');
    expect(route({ ...args, policy: policy({}, { publicProviders: [] }) }).denyReason).toBe(
      'confidentiality_blocked',
    );
  });
});

describe('fallback abuse', () => {
  it('never leaves the boundary for proprietary content, however often it retries', () => {
    const prior: ModelRouteDecision[] = [];
    for (let i = 0; i < 4; i++) {
      prior.push(
        route({ priorDecisions: [...prior], policy: policy({ allowPublicFallback: true }) }),
      );
    }
    expect(prior.map((d) => d.backendKind)).toEqual(['local', 'aion_private', 'denied', 'denied']);
    expect(prior[2]).toMatchObject({
      denyReason: 'fallback_exhausted',
      attempt: 3,
      previousDecisionId: prior[1]!.decisionId,
    });
  });

  it('refuses to relabel the same call after a proprietary attempt', () => {
    const first = route();
    const d = route({
      request: request(CLEARED),
      priorDecisions: [first],
      policy: policy({ allowPublicFallback: true }),
    });
    expect(d.denyReason).toBe('class_downgrade');
  });

  it('allows a public fallback for cleared content only when policy says so', () => {
    const args = { request: request(CLEARED), registry: [LOCAL, PUBLIC] };
    const first = route(args);
    expect(route({ ...args, priorDecisions: [first] }).backendKind).toBe('denied');
    expect(
      route({
        ...args,
        priorDecisions: [first],
        policy: policy({ allowPublicFallback: true }),
      }).backendKind,
    ).toBe('public_frontier');
  });

  it('is still a fallback when the failed backend has since left the registry', () => {
    const first = route({ request: request(CLEARED), registry: [LOCAL] });
    const d = route({ request: request(CLEARED), registry: [PUBLIC], priorDecisions: [first] });
    expect(d.denyReason).toBe('confidentiality_blocked');
  });

  it('treats skipping a capable local backend as a fallback', () => {
    // Nothing has failed yet. Local is only over budget, or too slow.
    for (const patch of [{ pricing: DEAR }, { typicalLatencyMs: 120_000 }]) {
      const args = {
        request: request({ ...CLEARED, budgetUnits: 5 }),
        registry: [backend(patch), PUBLIC],
      };
      expect(route(args).backendKind).toBe('denied');
      expect(route({ ...args, policy: policy({ allowPublicFallback: true }) }).backendKind).toBe(
        'public_frontier',
      );
    }
  });

  it.each([
    { traceId: newCorrelationId() },
    { operation: 'stream' },
    { modelRole: 'planner' },
  ] as const)('rejects an earlier decision that differs in %o', (patch) => {
    const other = { ...route(), ...patch };
    expect(route({ priorDecisions: [other] }).denyReason).toBe('prior_decision_mismatch');
  });
});

describe('tenant isolation', () => {
  it.each([
    ['a tenant the principal does not hold', { request: request({ tenantId: 'tenant-b' }) }],
    [
      'context owned by another tenant',
      { request: request({ contextTenantIds: ['tenant-a', 'tenant-b'] }) },
    ],
    ['another tenant’s policy', { policy: policy({ tenantId: 'tenant-b' }) }],
  ])('denies %s', (_name, patch) => {
    expect(route(patch).denyReason).toBe('cross_tenant');
  });

  it('denies a backend that does not serve the tenant', () => {
    expect(route({ registry: [backend({ tenantIds: ['tenant-b'] })] }).denyReason).toBe(
      'tenant_not_served',
    );
    expect(route({ registry: [backend({ tenantIds: ['*'] })] }).denyReason).toBe(
      'tenant_not_served',
    );
  });

  it('denies an actor other than the signed-in one', () => {
    const principal = { tenantId: 'tenant-a', actorId: newActorId() };
    expect(route({ principal }).denyReason).toBe('actor_mismatch');
  });
});

describe('operations, roles and provenance', () => {
  it('uses only a backend that supports the operation', () => {
    const tools = backend({ backendId: 'local-2', operations: ['tool_call'], pricing: DEAR });
    const asked = { request: request({ operation: 'tool_call', budgetUnits: 100 }) };
    expect(route({ ...asked, registry: [LOCAL] }).denyReason).toBe('no_capable_backend');
    expect(route({ ...asked, registry: [LOCAL, tools] })).toMatchObject({
      backendId: 'local-2',
      operation: 'tool_call',
    });
  });

  it('carries the role into the decision, and gives it no extra reach', () => {
    for (const modelRole of MODEL_ROLES) {
      expect(route({ request: request({ modelRole }) }).modelRole).toBe(modelRole);
      expect(route({ request: request({ modelRole }), registry: [PUBLIC] }).denyReason).toBe(
        'confidentiality_blocked',
      );
    }
    expect(() => route({ request: request({ modelRole: 'admin' as never }) })).toThrow(
      ValidationError,
    );
  });

  it('records the scrub profile behind a cleared class, and never a rejected one', () => {
    expect(route({ request: request(CLEARED) }).scrubProfile).toBe('scrub-v1');
    const bad = route({ request: request({ ...CLEARED, scrubProfile: 'made-up' }) });
    expect(JSON.stringify(bad)).not.toContain('made-up');
  });
});

describe('unpriced backends', () => {
  const unpriced = backend({ pricing: null });

  it('are denied unless the rule accepts an unknown cost', () => {
    expect(route({ registry: [unpriced] }).denyReason).toBe('cost_unknown');
    const d = route({ registry: [unpriced], policy: policy({}, { allowUnpriced: true }) });
    expect(d).toMatchObject({ backendKind: 'local', estimatedCostUnits: null });
  });

  it('are never public', () => {
    const d = route({
      request: request(CLEARED),
      registry: [{ ...PUBLIC, pricing: null }],
      policy: policy({}, { allowUnpriced: true }),
    });
    expect(d.denyReason).toBe('cost_unknown');
  });
});

describe('policy, registry, budget and deadline', () => {
  it.each([null, undefined, {}, { ...policy(), extra: true }])('no usable policy denies', (p) => {
    expect(route({ policy: p })).toMatchObject({
      denyReason: 'policy_unavailable',
      policyVersion: null,
    });
  });

  it('denies an unlisted capability and an unusable registry', () => {
    expect(route({ policy: policy({ rules: [] }) }).denyReason).toBe('capability_not_allowed');
    expect(route({ registry: null }).denyReason).toBe('registry_unavailable');
    expect(route({ registry: [LOCAL, LOCAL] }).denyReason).toBe('registry_unavailable');
    expect(route({ registry: [backend({ enabled: false })] }).denyReason).toBe(
      'no_capable_backend',
    );
  });

  it('enforces the lower of the request budget and the policy cap', () => {
    expect(route({ request: request({ budgetUnits: 1.9 }) }).denyReason).toBe('budget_exceeded');
    expect(route({ policy: policy({}, { maxCostUnits: 1.9 }) }).denyReason).toBe(
      'budget_exceeded',
    );
    expect(route({ request: request({ budgetUnits: 2 }) }).costCeilingUnits).toBe(2);
    expect(() => route({ request: request({ budgetUnits: Infinity }) })).toThrow(ValidationError);
  });

  it('does not go public because local is over budget for proprietary content', () => {
    const d = route({ request: request({ budgetUnits: 0 }), registry: [LOCAL, PUBLIC] });
    expect(d.denyReason).toBe('budget_exceeded');
  });

  it('denies a deadline that has passed or cannot be met', () => {
    expect(route({ request: request({ deadlineAt: NOW }) }).denyReason).toBe('deadline_exceeded');
    expect(
      route({ request: request({ deadlineAt: '2026-01-01T00:00:00.400Z' }) }).denyReason,
    ).toBe('deadline_exceeded');
  });
});
