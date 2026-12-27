import {
  KERNEL_OBLIGATION_DECISION,
  KernelDecision,
  KernelDecisionId,
  KernelPolicyBundle,
  KernelRequest,
  type KernelDecisionKind,
  type KernelObligation,
  type KernelPolicyRule,
  type KernelReasonCode,
} from '../contracts/policy-kernel.js';
import type { Clock } from '../observability/clock.js';
import {
  isPositiveDuration,
  readClock,
  requestProblem,
  safeLookup,
  withinWindow,
  type GovernanceLookup,
} from './governance-support.js';

/**
 * Policy Kernel evaluator (AIO-166, RFC-SEC-002 — PROPOSED, not wired in).
 *
 * Deterministic: the same request, bundle, clock reading and id give the same
 * decision. It decides and never executes. It does not replace PolicyEngine,
 * whose risk, permission and approval checks still stand on their own.
 *
 * Precedence: any DENY rule wins; otherwise every matching obligation is
 * collected; otherwise a matching ALLOW; otherwise default deny.
 */
export interface PolicyKernelDeps {
  clock: Clock;
  /** Mints `pdec_…` ids. */
  newDecisionId: () => string;
  /**
   * Returns the CURRENT bundle for a tenant (validated here). Must bound its
   * own latency: a rejection is denied, a promise that never settles is not a
   * decision.
   */
  lookupPolicy: GovernanceLookup<{ tenantId: string }>;
  /** Upper bound on how long a non-DENY decision stays usable. */
  decisionTtlMs: number;
}

const REASON_TEXT: Record<KernelReasonCode, string> = {
  allowed_by_rule: 'a policy rule allows this request',
  obligation_required: 'permitted only once every listed obligation is met',
  explicit_deny: 'a policy rule explicitly denies this request',
  default_deny: 'no policy rule covers this request',
  missing_identity: 'no verified actor was supplied',
  stale_identity: 'the actor verification is expired or not yet valid',
  malformed_request: 'the request is malformed',
  tenant_mismatch: 'actor, request and resource are not in the same tenant',
  environment_mismatch: 'the actor is not verified for this environment',
  policy_unavailable: 'the policy could not be read',
  malformed_policy: 'the policy is malformed',
  stale_policy: 'the policy version is not the current, effective one',
  kernel_misconfigured: 'the kernel clock, id source or lifetime is unusable',
};

/** Used only when the injected id source fails; always paired with DENY. */
const UNAVAILABLE_DECISION_ID = KernelDecisionId.parse('pdec_unavailable');

const HEADLINE_ORDER = ['quorum', 'approval', 'isolation', 'redaction'] as const;

function obligationKey(o: KernelObligation): string {
  switch (o.kind) {
    case 'approval':
      return 'approval';
    case 'quorum':
      return `quorum:${String(o.approvers).padStart(16, '0')}`;
    case 'isolation':
      return `isolation:${o.profile}`;
    case 'redaction':
      return `redaction:${JSON.stringify([...new Set(o.dataClasses)].sort())}`;
  }
}

/** De-duplicated union in a stable, strictest-kind-first order. */
export function mergeKernelObligations(
  ...lists: readonly (readonly KernelObligation[])[]
): KernelObligation[] {
  const byKey = new Map(lists.flat().map((o) => [obligationKey(o), o]));
  return [...byKey.entries()]
    .sort(([ka, a], [kb, b]) => {
      const rank =
        HEADLINE_ORDER.indexOf(a.kind) - HEADLINE_ORDER.indexOf(b.kind);
      return rank !== 0 ? rank : ka < kb ? -1 : 1;
    })
    .map(([, o]) => o);
}

/** The headline decision for a set of outstanding obligations. */
export function decisionForObligations(
  obligations: readonly KernelObligation[],
): Exclude<KernelDecisionKind, 'DENY'> {
  const first = mergeKernelObligations(obligations)[0];
  return first ? KERNEL_OBLIGATION_DECISION[first.kind] : 'ALLOW';
}

function selects(selector: '*' | readonly string[], value: string): boolean {
  return selector === '*' || selector.includes(value);
}

function ruleMatches(rule: KernelPolicyRule, request: KernelRequest): boolean {
  return (
    selects(rule.tenants, request.tenantId) &&
    selects(rule.actorRefs, request.actor.actorRef) &&
    selects(rule.actorKinds, request.actor.actorKind) &&
    selects(rule.missionIds, request.missionId) &&
    selects(rule.capabilities, request.capability) &&
    selects(rule.resourceRefs, request.resource.resourceRef) &&
    selects(rule.environments, request.environment)
  );
}

function parseRequest(
  input: unknown,
): { request: KernelRequest } | { reasonCode: KernelReasonCode } {
  try {
    const parsed = KernelRequest.safeParse(input);
    if (parsed.success) return { request: parsed.data };
    const actor =
      typeof input === 'object' && input !== null
        ? (input as { actor?: unknown }).actor
        : undefined;
    return { reasonCode: actor == null ? 'missing_identity' : 'malformed_request' };
  } catch {
    return { reasonCode: 'malformed_request' };
  }
}

/** Decide one request. Always resolves; every failure is a DENY. */
export async function evaluatePolicyKernel(
  input: unknown,
  deps: PolicyKernelDeps,
): Promise<KernelDecision> {
  const parsed = parseRequest(input);
  const request = 'request' in parsed ? parsed.request : null;

  const lookup = request
    ? await safeLookup(deps.lookupPolicy, { tenantId: request.tenantId })
    : undefined;

  let bundle: KernelPolicyBundle | null = null;
  if (lookup?.ok) {
    try {
      const result = KernelPolicyBundle.safeParse(lookup.value);
      if (result.success) bundle = result.data;
    } catch {
      // Unreadable value: stays null and is denied as malformed below.
    }
  }

  // Read the clock after the lookup, so time spent waiting counts.
  const nowMs = readClock(deps.clock);
  let decisionId: KernelDecisionId | undefined;
  try {
    decisionId = KernelDecisionId.parse(deps.newDecisionId());
  } catch {
    decisionId = undefined;
  }

  const evaluatedAt = new Date(nowMs ?? 0).toISOString();
  const base = {
    decisionId: decisionId ?? UNAVAILABLE_DECISION_ID,
    request,
    policyId: bundle?.policyId ?? null,
    policyVersion: bundle?.version ?? null,
    evaluatedAt,
  };
  const deny = (
    reasonCode: KernelReasonCode,
    matchedRuleIds: string[] = [],
  ): KernelDecision => ({
    ...base,
    decision: 'DENY',
    reasonCode,
    reason: REASON_TEXT[reasonCode],
    matchedRuleIds,
    obligations: [],
    expiresAt: evaluatedAt,
  });

  if (
    nowMs === undefined ||
    decisionId === undefined ||
    !isPositiveDuration(deps.decisionTtlMs)
  ) {
    return deny('kernel_misconfigured');
  }
  if (!request) {
    return deny('reasonCode' in parsed ? parsed.reasonCode : 'malformed_request');
  }
  const problem = requestProblem(request, nowMs);
  if (problem) return deny(problem);
  if (!lookup?.ok || lookup.value == null) return deny('policy_unavailable');
  if (!bundle) return deny('malformed_policy');
  if (
    bundle.version !== request.policyVersion ||
    !withinWindow(bundle.effectiveAt, bundle.expiresAt, nowMs)
  ) {
    return deny('stale_policy');
  }

  const matched = bundle.rules.filter((rule) => ruleMatches(rule, request));
  const ids = (rules: KernelPolicyRule[]) => rules.map((r) => r.ruleId).sort();

  const denies = matched.filter((rule) => rule.effect === 'DENY');
  if (denies.length > 0) return deny('explicit_deny', ids(denies));
  if (matched.length === 0) return deny('default_deny');

  const obligations = mergeKernelObligations(
    matched.flatMap((rule) => (rule.obligation ? [rule.obligation] : [])),
  );
  const reasonCode =
    obligations.length > 0 ? 'obligation_required' : 'allowed_by_rule';
  const expiresMs = Math.min(
    nowMs + deps.decisionTtlMs,
    Date.parse(bundle.expiresAt),
    Date.parse(request.actor.expiresAt),
  );
  return {
    ...base,
    decision: decisionForObligations(obligations),
    reasonCode,
    reason: REASON_TEXT[reasonCode],
    matchedRuleIds: ids(matched),
    obligations,
    expiresAt: new Date(expiresMs).toISOString(),
  };
}

/** Field-by-field equality of two parsed requests (key order is irrelevant). */
function sameRequest(a: KernelRequest, b: KernelRequest): boolean {
  const classes = (r: KernelRequest) =>
    JSON.stringify([...new Set(r.resource.dataClasses)].sort());
  return (
    a.actor.actorKind === b.actor.actorKind &&
    a.actor.actorRef === b.actor.actorRef &&
    a.actor.tenantId === b.actor.tenantId &&
    a.actor.environment === b.actor.environment &&
    a.tenantId === b.tenantId &&
    a.missionId === b.missionId &&
    a.capability === b.capability &&
    a.resource.resourceRef === b.resource.resourceRef &&
    a.resource.tenantId === b.resource.tenantId &&
    classes(a) === classes(b) &&
    a.environment === b.environment &&
    a.policyVersion === b.policyVersion
  );
}

/**
 * Enforcement-side check: is this decision an unexpired ALLOW for exactly this
 * request? REQUIRE_* is always false here — proving that obligations were met
 * belongs to the approval contract (RFC-SEC-008), not to this module.
 */
export function kernelDecisionPermits(
  decision: unknown,
  request: unknown,
  clock: Clock,
): boolean {
  try {
    const d = KernelDecision.safeParse(decision);
    const r = KernelRequest.safeParse(request);
    const nowMs = readClock(clock);
    if (!d.success || !r.success || nowMs === undefined) return false;
    return (
      d.data.decision === 'ALLOW' &&
      d.data.request !== null &&
      sameRequest(d.data.request, r.data) &&
      d.data.policyVersion === r.data.policyVersion &&
      requestProblem(r.data, nowMs) === undefined &&
      withinWindow(d.data.evaluatedAt, d.data.expiresAt, nowMs)
    );
  } catch {
    return false;
  }
}
