import {
  ModelRegistry,
  ModelRouteDecision,
  ModelRouteRequest,
  ModelRoutingPolicy,
  type InferenceClass,
  type ModelBackend,
  type ModelRouteDenyReason,
  type ModelRouteRationale,
  type RunnableBackendKind,
} from '../contracts/model-routing.js';
import type { RouteDecisionId } from '../contracts/identifiers.js';
import { tenantScopeAllows } from '../contracts/scope.js';
import { ValidationError } from '../errors/index.js';

/**
 * Sovereign model routing (ADR-017).
 *
 * Pure and deterministic: the registry, policy, time and decision id all come in
 * as arguments, so the same input always gives the same decision. Nothing is
 * read, stored or called.
 *
 * A fallback is not a separate path. The caller asks again with the earlier
 * decisions in `priorDecisions`, and every rule is applied from the start.
 */
export interface RouteModelInput {
  request: ModelRouteRequest;
  /** Established by Runtime from the credential, never copied from the request. */
  principal: { tenantId: string; actorId: string };
  /** Null when it could not be loaded. Untrusted shape: it is validated here. */
  policy: unknown;
  /** Null when it could not be loaded. Untrusted shape: it is validated here. */
  registry: unknown;
  /** Earlier decisions for the same trace, oldest first. */
  priorDecisions?: readonly ModelRouteDecision[];
  decisionId: RouteDecisionId;
  /** UTC ISO-8601. */
  now: string;
}

/** Order of preference per class. A kind that is absent is never used. */
const KIND_ORDER: Record<InferenceClass, readonly RunnableBackendKind[]> = {
  proprietary: ['local', 'aion_private', 'deterministic'],
  non_proprietary: ['local', 'aion_private', 'public_frontier', 'deterministic'],
  unknown: [],
};

const RATIONALE: Record<RunnableBackendKind, ModelRouteRationale> = {
  local: 'local_selected',
  aion_private: 'aion_private_selected',
  deterministic: 'deterministic_selected',
  public_frontier: 'public_allowlisted',
};

/**
 * The class the router will act on. A `non_proprietary` claim holds only with an
 * approved scrub profile and a statement that no proprietary context is attached.
 * Otherwise it is `unknown`. A claim is never made less strict.
 */
export function classifyInference(
  request: Pick<
    ModelRouteRequest,
    'inferenceClass' | 'scrubProfile' | 'proprietaryContextAttached'
  >,
  approvedScrubProfiles: readonly string[],
): InferenceClass {
  if (request.inferenceClass !== 'non_proprietary') return request.inferenceClass;
  const evidenced =
    request.proprietaryContextAttached === false &&
    request.scrubProfile !== undefined &&
    approvedScrubProfiles.includes(request.scrubProfile);
  return evidenced ? 'non_proprietary' : 'unknown';
}

/** Null when the backend is unpriced. */
function estimateUnits(backend: ModelBackend, request: ModelRouteRequest): number | null {
  if (!backend.pricing) return null;
  return (
    (request.inputTokens * backend.pricing.inputUnitsPer1k +
      request.maxTokens * backend.pricing.outputUnitsPer1k) /
    1000
  );
}

export function routeModel(input: RouteModelInput): ModelRouteDecision {
  const parsed = ModelRouteRequest.safeParse(input.request);
  if (!parsed.success) {
    // Paths only: a rejected value could be prompt text.
    throw new ValidationError('invalid model route request', {
      fields: parsed.error.issues.map((i) => i.path.join('.') || i.code),
    });
  }
  const request = parsed.data;
  const prior = input.priorDecisions ?? [];
  const policyResult = ModelRoutingPolicy.safeParse(input.policy);
  const policy = policyResult.success ? policyResult.data : null;
  const inferenceClass = classifyInference(request, policy?.approvedScrubProfiles ?? []);
  const last = prior.at(-1);

  const base = {
    decisionId: input.decisionId,
    traceId: request.traceId,
    policyVersion: policy?.policyVersion ?? null,
    tenantId: request.tenantId,
    actorId: request.actorId,
    capability: request.capability,
    operation: request.operation,
    ...(request.modelRole ? { modelRole: request.modelRole } : {}),
    ...(inferenceClass === 'non_proprietary' ? { scrubProfile: request.scrubProfile } : {}),
    inferenceClass,
    deadlineAt: request.deadlineAt,
    decidedAt: input.now,
    attempt: prior.length + 1,
    ...(last ? { previousDecisionId: last.decisionId } : {}),
  };
  const deny = (reason: ModelRouteDenyReason): ModelRouteDecision =>
    ModelRouteDecision.parse({
      ...base,
      backendKind: 'denied',
      providerName: 'none',
      model: 'none',
      rationaleCode: reason,
      denyReason: reason,
      costCeilingUnits: 0,
      estimatedCostUnits: 0,
    });

  // 1. Who is asking, and whose data is attached.
  const { principal } = input;
  if (
    principal.tenantId !== request.tenantId ||
    !request.contextTenantIds.every((owner) => tenantScopeAllows(principal.tenantId, owner))
  ) {
    return deny('cross_tenant');
  }
  if (principal.actorId !== request.actorId) return deny('actor_mismatch');

  // 2. No policy, no route. A policy for another tenant is no policy.
  if (!policy) return deny('policy_unavailable');
  if (policy.tenantId !== request.tenantId) return deny('cross_tenant');

  // 3. Earlier attempts must belong to this call, and the class may not loosen.
  if (
    prior.some(
      (d) =>
        d.traceId !== request.traceId ||
        d.tenantId !== request.tenantId ||
        d.actorId !== request.actorId ||
        d.capability !== request.capability ||
        d.operation !== request.operation ||
        d.modelRole !== request.modelRole,
    )
  ) {
    return deny('prior_decision_mismatch');
  }
  if (
    inferenceClass !== 'proprietary' &&
    prior.some((d) => d.inferenceClass === 'proprietary')
  ) {
    return deny('class_downgrade');
  }
  if (inferenceClass === 'unknown') return deny('class_unknown');

  const rule = policy.rules.find((r) => r.capability === request.capability);
  if (!rule) return deny('capability_not_allowed');

  const remainingMs = Date.parse(request.deadlineAt) - Date.parse(input.now);
  if (!(remainingMs > 0)) return deny('deadline_exceeded');

  const registryResult = ModelRegistry.safeParse(input.registry);
  if (!registryResult.success) return deny('registry_unavailable');

  // 4. Narrow the registry. The first rule that leaves nothing is the reason.
  const order = KIND_ORDER[inferenceClass];
  const tried = new Set(prior.map((d) => d.backendId));
  const costCeilingUnits = Math.min(request.budgetUnits, rule.maxCostUnits);
  const capable = (b: ModelBackend): boolean =>
    b.enabled &&
    b.capabilities.includes(request.capability) &&
    b.operations.includes(request.operation) &&
    request.inputTokens <= b.maxInputTokens &&
    request.maxTokens <= b.maxOutputTokens;
  const servesTenant = (b: ModelBackend): boolean => b.tenantIds.includes(request.tenantId);
  // Going public past a private backend that could do the work is a fallback,
  // whether that backend failed or was only too slow or over budget.
  const publicIsFallback =
    prior.length > 0 ||
    registryResult.data.some(
      (b) =>
        (b.backendKind === 'local' || b.backendKind === 'aion_private') &&
        capable(b) &&
        servesTenant(b),
    );
  const kindAllowed = (b: ModelBackend): boolean => {
    if (!order.includes(b.backendKind)) return false;
    if (b.backendKind === 'deterministic') return rule.allowDeterministic;
    if (b.backendKind !== 'public_frontier') return true;
    return (
      rule.publicProviders.includes(b.providerName) &&
      (!publicIsFallback || policy.allowPublicFallback)
    );
  };
  const steps: ReadonlyArray<[ModelRouteDenyReason, (b: ModelBackend) => boolean]> = [
    ['no_capable_backend', capable],
    ['tenant_not_served', servesTenant],
    ['confidentiality_blocked', kindAllowed],
    ['fallback_exhausted', (b) => !tried.has(b.backendId)],
    ['deadline_exceeded', (b) => b.typicalLatencyMs <= remainingMs],
    [
      'cost_unknown',
      (b) => b.pricing !== null || (rule.allowUnpriced && b.backendKind !== 'public_frontier'),
    ],
    ['budget_exceeded', (b) => (estimateUnits(b, request) ?? 0) <= costCeilingUnits],
  ];
  let candidates: ModelBackend[] = registryResult.data;
  for (const [reason, keep] of steps) {
    candidates = candidates.filter(keep);
    if (candidates.length === 0) return deny(reason);
  }

  // 5. Kind first, always. The model hint, cost and speed only break ties.
  const price = (b: ModelBackend): number => estimateUnits(b, request) ?? Number.MAX_VALUE;
  const hinted = (b: ModelBackend): number => (b.model === request.preferredModel ? 0 : 1);
  const [chosen] = candidates.sort(
    (a, b) =>
      order.indexOf(a.backendKind) - order.indexOf(b.backendKind) ||
      hinted(a) - hinted(b) ||
      price(a) - price(b) ||
      a.typicalLatencyMs - b.typicalLatencyMs ||
      (a.backendId < b.backendId ? -1 : 1),
  );

  return ModelRouteDecision.parse({
    ...base,
    backendKind: chosen!.backendKind,
    backendId: chosen!.backendId,
    providerName: chosen!.providerName,
    model: chosen!.model,
    rationaleCode: RATIONALE[chosen!.backendKind],
    costCeilingUnits,
    estimatedCostUnits: estimateUnits(chosen!, request),
  });
}
