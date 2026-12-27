import { z } from 'zod';
import { Capability } from './capability.js';
import { ActorId, CorrelationId, RouteDecisionId } from './identifiers.js';

/**
 * Model routing contract — `model.generate@1` (ADR-017, AIO-150).
 *
 * Names follow aion-docs/architecture/sovereign-model-router.md. The router
 * decides *where inference runs*. It holds no vendor SDK, makes no network call
 * and grants no authority: PolicyEngine still decides whether the work may
 * happen at all.
 *
 * Only {@link ModelGenerateRequest}, {@link ModelProviderReply},
 * {@link ModelStreamEvent} and {@link ModelGenerateResult} hold content.
 * The route request, decision and telemetry are strict and have no field for it,
 * so a prompt cannot ride along by accident.
 */
export const MODEL_GENERATE_SERVICE_KEY = 'model.generate@1';

export const INFERENCE_CLASSES = ['proprietary', 'non_proprietary', 'unknown'] as const;
export const InferenceClass = z.enum(INFERENCE_CLASSES);
export type InferenceClass = z.infer<typeof InferenceClass>;

/** What the caller wants back (AIO-16). A backend lists the ones it supports. */
export const MODEL_OPERATIONS = ['generate', 'structured_output', 'tool_call', 'stream'] as const;
export const ModelOperation = z.enum(MODEL_OPERATIONS);
export type ModelOperation = z.infer<typeof ModelOperation>;

/** The part a model plays in a larger job (AIO-155). Provenance, not permission. */
export const MODEL_ROLES = ['planner', 'executor', 'assessor'] as const;
export const ModelRole = z.enum(MODEL_ROLES);
export type ModelRole = z.infer<typeof ModelRole>;

export const BACKEND_KINDS = [
  'local',
  'aion_private',
  'deterministic',
  'public_frontier',
  'denied',
] as const;
export const BackendKind = z.enum(BACKEND_KINDS);
export type BackendKind = z.infer<typeof BackendKind>;

/** The kinds that can run something. `denied` is only ever a decision. */
export const RunnableBackendKind = BackendKind.exclude(['denied']);
export type RunnableBackendKind = z.infer<typeof RunnableBackendKind>;

export const MODEL_ROUTE_DENY_REASONS = [
  'policy_unavailable',
  'registry_unavailable',
  'cross_tenant',
  'actor_mismatch',
  'class_unknown',
  'class_downgrade',
  'prior_decision_mismatch',
  'capability_not_allowed',
  'no_capable_backend',
  'tenant_not_served',
  'confidentiality_blocked',
  'fallback_exhausted',
  'deadline_exceeded',
  'cost_unknown',
  'budget_exceeded',
] as const;
export const ModelRouteDenyReason = z.enum(MODEL_ROUTE_DENY_REASONS);
export type ModelRouteDenyReason = z.infer<typeof ModelRouteDenyReason>;

export const ModelRouteRationale = z.enum([
  'local_selected',
  'aion_private_selected',
  'deterministic_selected',
  'public_allowlisted',
  ...MODEL_ROUTE_DENY_REASONS,
]);
export type ModelRouteRationale = z.infer<typeof ModelRouteRationale>;

/** Abstract cost units, as elsewhere in Core. Infinity is not a budget. */
const units = z.number().finite().nonnegative();
const tokens = z.number().int().nonnegative();
const label = z.string().min(1).max(200);

/** What the router needs to know. Never the prompt. */
export const ModelRouteRequest = z
  .object({
    /** Groups every attempt for one generate call. */
    traceId: CorrelationId,
    tenantId: label,
    actorId: ActorId,
    capability: Capability,
    operation: ModelOperation.default('generate'),
    modelRole: ModelRole.optional(),
    /** Missing or unrecognised means `unknown`, which is denied. */
    inferenceClass: InferenceClass.catch('unknown'),
    /** Documented scrub profile. Needed to claim `non_proprietary`. */
    scrubProfile: label.optional(),
    /** Must be stated `false` to claim `non_proprietary`. */
    proprietaryContextAttached: z.boolean().optional(),
    /** Owners of any attached context. Each must be the requesting tenant. */
    contextTenantIds: z.array(label).default([]),
    inputTokens: tokens,
    maxTokens: tokens.positive(),
    budgetUnits: units,
    deadlineAt: z.string().datetime(),
    /** A hint within one backend kind. It never changes the kind. */
    preferredModel: label.optional(),
  })
  .strict();
export type ModelRouteRequest = z.infer<typeof ModelRouteRequest>;

/** Opaque to Core, which has no JSON Schema engine. */
const jsonSchema = z.record(z.unknown());

export const ModelTurn = z
  .object({ role: z.enum(['user', 'assistant']), content: z.string().min(1) })
  .strict();
export type ModelTurn = z.infer<typeof ModelTurn>;

export const ModelToolDefinition = z
  .object({
    name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    description: z.string(),
    inputSchema: jsonSchema,
  })
  .strict();
export type ModelToolDefinition = z.infer<typeof ModelToolDefinition>;

export const ModelGenerateRequest = ModelRouteRequest.extend({
  system: z.string(),
  /** Earlier turns, oldest first. `user` is the new one. */
  history: z.array(ModelTurn).default([]),
  user: z.string().min(1),
  /** Set exactly for `structured_output`. */
  outputSchema: jsonSchema.optional(),
  /** Set exactly for `tool_call`. */
  tools: z.array(ModelToolDefinition).min(1).optional(),
})
  .strict()
  .superRefine((r, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    if ((r.operation === 'structured_output') !== (r.outputSchema !== undefined)) {
      issue('outputSchema', 'is set exactly for structured_output');
    }
    if ((r.operation === 'tool_call') !== (r.tools !== undefined)) {
      issue('tools', 'is set exactly for tool_call');
    }
    if (r.tools && new Set(r.tools.map((t) => t.name)).size !== r.tools.length) {
      issue('tools', 'names must be unique');
    }
  });
export type ModelGenerateRequest = z.infer<typeof ModelGenerateRequest>;

/** One backend the registry knows about. Configuration, never an address or key. */
export const ModelBackend = z
  .object({
    backendId: label,
    backendKind: RunnableBackendKind,
    /** `llm.name`, e.g. "local". */
    providerName: label,
    model: label,
    capabilities: z.array(Capability).min(1),
    operations: z.array(ModelOperation).min(1),
    /** Tenants this backend may serve. No wildcard. */
    tenantIds: z.array(label),
    enabled: z.boolean(),
    maxInputTokens: tokens,
    maxOutputTokens: tokens,
    /** Null when nobody has priced this backend. Zero means "known to be free". */
    pricing: z.object({ inputUnitsPer1k: units, outputUnitsPer1k: units }).strict().nullable(),
    typicalLatencyMs: z.number().finite().nonnegative(),
  })
  .strict();
export type ModelBackend = z.infer<typeof ModelBackend>;

export const ModelRegistry = z
  .array(ModelBackend)
  .refine((list) => new Set(list.map((b) => b.backendId)).size === list.length, {
    message: 'backendId must be unique',
  });
export type ModelRegistry = z.infer<typeof ModelRegistry>;

/** One tenant's routing policy. Anything it does not list is denied. */
export const ModelRoutingPolicy = z
  .object({
    policyVersion: label,
    tenantId: label,
    /** Scrub profiles accepted as evidence for `non_proprietary`. */
    approvedScrubProfiles: z.array(label).default([]),
    /** May a public backend take over after another backend failed? */
    allowPublicFallback: z.boolean().default(false),
    rules: z
      .array(
        z
          .object({
            capability: Capability,
            maxCostUnits: units,
            allowDeterministic: z.boolean().default(false),
            /** May an unpriced backend inside the boundary be used? Never a public one. */
            allowUnpriced: z.boolean().default(false),
            /** Public providers allowed for `non_proprietary` content. */
            publicProviders: z.array(label).default([]),
          })
          .strict(),
      )
      .refine((rules) => new Set(rules.map((r) => r.capability)).size === rules.length, {
        message: 'one rule per capability',
      }),
  })
  .strict();
export type ModelRoutingPolicy = z.infer<typeof ModelRoutingPolicy>;

/** The auditable answer. Safe to store and log: it has no prompt or secret. */
export const ModelRouteDecision = z
  .object({
    decisionId: RouteDecisionId,
    traceId: CorrelationId,
    /** Null only when no usable policy was available. */
    policyVersion: label.nullable(),
    tenantId: label,
    actorId: ActorId,
    capability: Capability,
    operation: ModelOperation,
    modelRole: ModelRole.optional(),
    /** The approved scrub profile that supports a `non_proprietary` class. */
    scrubProfile: label.optional(),
    /** The class the router applied, which may be stricter than the one claimed. */
    inferenceClass: InferenceClass,
    backendKind: BackendKind,
    /** Absent when denied. */
    backendId: label.optional(),
    /** "none" when denied. */
    providerName: label,
    /** "none" when denied. */
    model: label,
    rationaleCode: ModelRouteRationale,
    denyReason: ModelRouteDenyReason.optional(),
    /** Most this attempt may spend. Zero when denied. */
    costCeilingUnits: units,
    /** Null when the backend is unpriced. */
    estimatedCostUnits: units.nullable(),
    deadlineAt: z.string().datetime(),
    decidedAt: z.string().datetime(),
    /** 1 for the first choice, higher for a fallback. */
    attempt: z.number().int().positive(),
    previousDecisionId: RouteDecisionId.optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    const denied = d.backendKind === 'denied';
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (denied !== (d.denyReason !== undefined)) issue('denyReason is set exactly when denied');
    if (denied && d.rationaleCode !== d.denyReason) issue('a denial states one reason');
    if (denied === (d.backendId !== undefined)) issue('backendId is set exactly when allowed');
    if (!denied && d.inferenceClass === 'unknown') issue('unknown content is never routed');
    if (d.backendKind === 'public_frontier' && d.inferenceClass !== 'non_proprietary') {
      issue('only non_proprietary content may reach a public backend');
    }
    if (d.backendKind === 'public_frontier' && d.estimatedCostUnits === null) {
      issue('a public backend must be priced');
    }
    if ((d.inferenceClass === 'non_proprietary') !== (d.scrubProfile !== undefined)) {
      issue('scrubProfile is set exactly when the content was cleared');
    }
  });
export type ModelRouteDecision = z.infer<typeof ModelRouteDecision>;

/** Closed set, so an upstream message (which may quote the prompt) never leaks. */
export const MODEL_ERROR_CODES = [
  'route_denied',
  'provider_unavailable',
  'provider_refused',
  'timeout',
  'invalid_response',
  'backend_mismatch',
  'cost_ceiling_exceeded',
] as const;
export const ModelErrorCode = z.enum(MODEL_ERROR_CODES);
export type ModelErrorCode = z.infer<typeof ModelErrorCode>;

/** A tool the model proposes to use. Core never runs it. */
export const ModelToolCall = z
  .object({ name: z.string().min(1), arguments: z.record(z.unknown()) })
  .strict();
export type ModelToolCall = z.infer<typeof ModelToolCall>;

/**
 * Cost in abstract units. **Not money**: nothing here is a dollar amount, and no
 * currency may be attached to it. `verified` needs both a figure reported for
 * the call and a priced backend. Everything else is `unverified`: `units` is
 * then a guess, or null when there is not even that.
 */
export const ModelCost = z
  .object({ units: units.nullable(), status: z.enum(['verified', 'unverified']) })
  .strict()
  .refine((c) => c.status === 'unverified' || c.units !== null, {
    message: 'a verified cost has a figure',
  });
export type ModelCost = z.infer<typeof ModelCost>;

/** What a provider answers. Checked on arrival, because an adapter can be wrong. */
export const ModelProviderReply = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      text: z.string(),
      /** The parsed value, for `structured_output`. */
      structured: z.unknown(),
      toolCalls: z.array(ModelToolCall).optional(),
      tokensIn: tokens.nullable(),
      tokensOut: tokens.nullable(),
      costUnits: units.nullable(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      errorCode: ModelErrorCode.exclude(['route_denied', 'backend_mismatch']),
      /** What the failed call cost, if known. */
      costUnits: units.nullable(),
    })
    .strict(),
]);
export type ModelProviderReply = z.infer<typeof ModelProviderReply>;

/** One piece of a stream. It ends with exactly one `done`. */
export const ModelStreamEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('delta'), text: z.string() }).strict(),
  z.object({ type: z.literal('done'), reply: ModelProviderReply }).strict(),
]);
export type ModelStreamEvent = z.infer<typeof ModelStreamEvent>;

export const ModelGenerateResult = z
  .object({
    text: z.string(),
    structured: z.unknown(),
    /** Proposals. Each needs its own PolicyEngine decision before it runs. */
    toolCalls: z.array(ModelToolCall),
    /** The last decision made. */
    route: ModelRouteDecision,
    tokensIn: tokens.nullable(),
    tokensOut: tokens.nullable(),
    latencyMs: z.number().nonnegative(),
    /** All attempts together. Verified only if every one of them is. */
    cost: ModelCost,
    ok: z.boolean(),
    errorCode: ModelErrorCode.nullable(),
  })
  .strict();
export type ModelGenerateResult = z.infer<typeof ModelGenerateResult>;
