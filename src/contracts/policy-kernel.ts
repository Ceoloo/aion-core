import { z } from 'zod';
import type { AuthorizationDecision } from './agent-security-evidence.js';
import { RegistryEnvironment } from './agent-registry.js';
import { Capability } from './capability.js';
import { MissionId } from './identifiers.js';
import { POLICY_DECISIONS, type PolicyDecisionKind } from './policy.js';

/**
 * Policy Kernel contract (AIO-166, RFC-SEC-002 — PROPOSED, not wired in).
 *
 * Extends the existing three-way {@link PolicyDecisionKind} with the three
 * gated outcomes the RFC adds. Nothing in the orchestrator or PolicyEngine
 * consumes this yet; see docs/sentinel-authority-contracts.md.
 *
 * Schemas are strict: an unrecognised field is a malformed input, and every
 * malformed input is denied by the evaluator in `policy/policy-kernel.ts`.
 */

/** The existing decisions, plus the RFC's quorum / isolation / redaction. */
export const KERNEL_DECISIONS = [
  ...POLICY_DECISIONS,
  'REQUIRE_QUORUM',
  'REQUIRE_ISOLATION',
  'REQUIRE_REDACTION',
] as const;
export const KernelDecisionKind = z.enum(KERNEL_DECISIONS);
export type KernelDecisionKind = z.infer<typeof KernelDecisionKind>;

/**
 * Project a kernel decision onto the existing three-way vocabulary.
 *
 * An existing consumer would clear REQUIRE_APPROVAL with ONE approval, and
 * cannot express isolation or redaction at all. Those three therefore project
 * to DENY: losing a distinction must never loosen the control.
 */
export function toPolicyDecisionKind(
  decision: KernelDecisionKind,
): PolicyDecisionKind {
  return decision === 'ALLOW' || decision === 'REQUIRE_APPROVAL'
    ? decision
    : 'DENY';
}

/** Project a kernel decision onto Agent Security Evidence vocabulary. */
export function toAuthorizationDecision(
  decision: KernelDecisionKind,
): AuthorizationDecision {
  if (decision === 'ALLOW') return 'allow';
  if (decision === 'DENY') return 'deny';
  return 'gated';
}

/** What must be satisfied before a REQUIRE_* decision may proceed. */
export const KernelObligation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('approval') }).strict(),
  z
    .object({
      kind: z.literal('quorum'),
      /** Number of DISTINCT authorized approvers. */
      approvers: z.number().int().min(2),
    })
    .strict(),
  z
    .object({ kind: z.literal('isolation'), profile: z.string().min(1) })
    .strict(),
  z
    .object({
      kind: z.literal('redaction'),
      /** Data classes to redact — same strings as `resourceDataClasses`. */
      dataClasses: z.array(z.string().min(1)).min(1),
    })
    .strict(),
]);
export type KernelObligation = z.infer<typeof KernelObligation>;

/** The decision each obligation kind produces on its own. */
export const KERNEL_OBLIGATION_DECISION = {
  quorum: 'REQUIRE_QUORUM',
  approval: 'REQUIRE_APPROVAL',
  isolation: 'REQUIRE_ISOLATION',
  redaction: 'REQUIRE_REDACTION',
} as const satisfies Record<KernelObligation['kind'], KernelDecisionKind>;

/** Identity kinds. See IDENTITY_KIND_BY_ACTOR_TYPE for the Actor mapping. */
export const IDENTITY_KINDS = [
  'human',
  'agent',
  'service',
  'device',
  'tool',
] as const;
export const IdentityKind = z.enum(IDENTITY_KINDS);
export type IdentityKind = z.infer<typeof IdentityKind>;

/**
 * An identity the enforcement point has already authenticated. Build it from
 * the authenticated principal, NEVER from a request body: a schema can check
 * its shape, not its truth.
 */
export const VerifiedActor = z
  .object({
    actorKind: IdentityKind,
    /** Canonical handle — `agentUri` when the agent has one, else its id. */
    actorRef: z.string().min(1),
    tenantId: z.string().min(1),
    environment: RegistryEnvironment,
    verifiedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
  })
  .strict();
export type VerifiedActor = z.infer<typeof VerifiedActor>;

/**
 * An exact resource reference. There is no pattern or prefix matching, and
 * `*` is not representable, so a reference can never widen itself.
 */
export const GovernedResourceRef = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/,
    'resource reference must be an exact identifier without wildcards or spaces',
  );
export type GovernedResourceRef = z.infer<typeof GovernedResourceRef>;

export const GovernedResource = z
  .object({
    resourceRef: GovernedResourceRef,
    /** Tenant that owns the resource (existing `resourceTenantId`). */
    tenantId: z.string().min(1),
    /** Existing `resourceDataClasses`. Explicit: [] states "none". */
    dataClasses: z.array(z.string().min(1)),
  })
  .strict();
export type GovernedResource = z.infer<typeof GovernedResource>;

export const KernelRequest = z
  .object({
    actor: VerifiedActor,
    tenantId: z.string().min(1),
    missionId: MissionId,
    capability: Capability,
    resource: GovernedResource,
    environment: RegistryEnvironment,
    /** Policy version the caller planned against; must still be current. */
    policyVersion: z.string().min(1),
  })
  .strict();
export type KernelRequest = z.infer<typeof KernelRequest>;

function selector<T extends z.ZodTypeAny>(item: T) {
  return z.union([z.literal('*'), z.array(item).min(1)]);
}

/**
 * One policy rule. Every selector is mandatory: matching everything has to be
 * written as '*', so forgetting a field cannot widen a rule.
 */
export const KernelPolicyRule = z
  .object({
    ruleId: z.string().min(1),
    effect: KernelDecisionKind,
    tenants: selector(z.string().min(1)),
    actorRefs: selector(z.string().min(1)),
    actorKinds: selector(IdentityKind),
    missionIds: selector(MissionId),
    capabilities: selector(Capability),
    resourceRefs: selector(GovernedResourceRef),
    environments: selector(RegistryEnvironment),
    /** Required on REQUIRE_* rules, forbidden on ALLOW / DENY. */
    obligation: KernelObligation.optional(),
  })
  .strict()
  .refine(
    (rule) =>
      rule.effect === 'ALLOW' || rule.effect === 'DENY'
        ? rule.obligation === undefined
        : rule.obligation !== undefined &&
          KERNEL_OBLIGATION_DECISION[rule.obligation.kind] === rule.effect,
    { message: 'obligation must match the rule effect' },
  );
export type KernelPolicyRule = z.infer<typeof KernelPolicyRule>;

export const KernelPolicyBundle = z
  .object({
    policyId: z.string().min(1),
    version: z.string().min(1),
    effectiveAt: z.string().datetime(),
    /** Mandatory: a policy nobody refreshes stops authorizing. */
    expiresAt: z.string().datetime(),
    rules: z.array(KernelPolicyRule),
  })
  .strict()
  .refine(
    (b) => new Set(b.rules.map((r) => r.ruleId)).size === b.rules.length,
    { message: 'ruleId must be unique within a bundle' },
  );
export type KernelPolicyBundle = z.infer<typeof KernelPolicyBundle>;

/** Branded kernel decision id (`pdec_…`) — evidence `policyDecisionId`. */
export const KernelDecisionId = z
  .string()
  .min(6)
  .refine((value) => value.startsWith('pdec_'), {
    message: 'KernelDecisionId must start with "pdec_"',
  })
  .brand('KernelDecisionId');
export type KernelDecisionId = z.infer<typeof KernelDecisionId>;

export const KERNEL_REASON_CODES = [
  'allowed_by_rule',
  'obligation_required',
  'explicit_deny',
  'default_deny',
  'missing_identity',
  'stale_identity',
  'malformed_request',
  'tenant_mismatch',
  'environment_mismatch',
  'policy_unavailable',
  'malformed_policy',
  'stale_policy',
  'kernel_misconfigured',
] as const;
export const KernelReasonCode = z.enum(KERNEL_REASON_CODES);
export type KernelReasonCode = z.infer<typeof KernelReasonCode>;

export const KernelDecision = z
  .object({
    decisionId: KernelDecisionId,
    decision: KernelDecisionKind,
    reasonCode: KernelReasonCode,
    /** Fixed text per code; never echoes caller input. */
    reason: z.string().min(1),
    /** Rules that produced the outcome, sorted. */
    matchedRuleIds: z.array(z.string().min(1)),
    /** Every obligation that applies — ALL must be met, not just the headline. */
    obligations: z.array(KernelObligation),
    /** Exactly what was decided; null when the request could not be parsed. */
    request: KernelRequest.nullable(),
    policyId: z.string().min(1).nullable(),
    policyVersion: z.string().min(1).nullable(),
    evaluatedAt: z.string().datetime(),
    /** Invalid at and after this instant. Denials expire at once (no caching). */
    expiresAt: z.string().datetime(),
  })
  .strict()
  .refine(
    (d) =>
      d.decision === 'ALLOW' || d.decision === 'DENY'
        ? d.obligations.length === 0
        : d.obligations.some(
            (o) => KERNEL_OBLIGATION_DECISION[o.kind] === d.decision,
          ),
    { message: 'obligations must match the decision' },
  )
  .refine(
    (d) =>
      d.decision === 'DENY' ||
      (d.request !== null && d.policyId !== null && d.policyVersion !== null),
    { message: 'a non-DENY decision must be bound to a request and policy' },
  );
export type KernelDecision = z.infer<typeof KernelDecision>;

/**
 * Shared shape for the identity / mission checks: either allowed with
 * its payload, or refused with a machine-readable code.
 */
export type GovernanceCheck<Code extends string, Payload> =
  | ({ allowed: true } & Payload)
  | { allowed: false; reasonCode: Code; reason: string };
