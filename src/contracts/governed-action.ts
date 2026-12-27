import { z } from 'zod';
import { RegistryEnvironment } from './agent-registry.js';
import { canonicalHash, canonicalJson } from './canonical-json.js';
import { Capability } from './capability.js';
import type { Command } from './command.js';
import { ExecutionId, MissionId } from './identifiers.js';
import { IDENTITY_KIND_BY_ACTOR_TYPE } from './identity-registry.js';
import {
  GovernedResourceRef,
  IdentityKind,
  KernelRequest,
  type GovernanceCheck,
} from './policy-kernel.js';

/**
 * Governed Action Envelope contract (AIO-169, RFC-SEC-005 — PROPOSED, not
 * wired in). The existing gateway and approval path are unchanged.
 *
 * Two layers, because an approval is given before an envelope is issued:
 *
 *  - {@link GovernedAction}: WHAT would happen. Its hash is what an approval
 *    binds to (AIO-172).
 *  - {@link GovernedActionEnvelope}: a short-lived, signed permission slip to
 *    do exactly that, once, at one enforcement point.
 */

/** Branded action id (`gact_…`; `act_…` is an ActorId). */
export const GovernedActionId = z
  .string()
  .min(6)
  .refine((value) => value.startsWith('gact_'), {
    message: 'GovernedActionId must start with "gact_"',
  })
  .brand('GovernedActionId');
export type GovernedActionId = z.infer<typeof GovernedActionId>;

/** Lower-case SHA-256 hex, as `hashExternalResult` already produces. */
export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/** Nothing is optional: an absent value is written as null, and is signed. */
export const GovernedAction = z
  .object({
    actionId: GovernedActionId,
    /** Existing approvals bind to an execution; null when none exists yet. */
    executionId: ExecutionId.nullable(),
    tenantId: z.string().min(1),
    actorKind: IdentityKind,
    actorRef: z.string().min(1),
    missionId: MissionId,
    capability: Capability,
    resourceRef: GovernedResourceRef,
    environment: RegistryEnvironment,
    /** {@link hashActionPayload} of the exact payload to be executed. */
    payloadHash: Sha256Hex,
    policyVersion: z.string().min(1),
  })
  .strict();
export type GovernedAction = z.infer<typeof GovernedAction>;

export const UnsignedGovernedActionEnvelope = GovernedAction.extend({
  envelopeVersion: z.literal('1'),
  /** The one enforcement point that may accept this. Exact, no wildcard. */
  audience: GovernedResourceRef,
  /** Unpredictable and used once per tenant and audience. */
  nonce: z.string().regex(/^[A-Za-z0-9_-]{22,128}$/),
  issuedAt: z.string().datetime(),
  /** Exclusive. */
  expiresAt: z.string().datetime(),
  /**
   * Names the key only. The algorithm belongs to the key, so an envelope
   * cannot choose a weaker one.
   */
  keyId: z.string().min(1),
}).strict();
export type UnsignedGovernedActionEnvelope = z.infer<
  typeof UnsignedGovernedActionEnvelope
>;

export const GovernedActionEnvelope = UnsignedGovernedActionEnvelope.extend({
  /** base64url without padding. Everything else is covered by it. */
  signature: z.string().regex(/^[A-Za-z0-9_-]+$/),
}).strict();
export type GovernedActionEnvelope = z.infer<typeof GovernedActionEnvelope>;

/** Domain tags: bytes made for one purpose never verify for another. */
export const ACTION_PAYLOAD_DOMAIN = 'aion.action-payload.v1';
export const GOVERNED_ACTION_DOMAIN = 'aion.governed-action.v1';
export const GOVERNED_ACTION_ENVELOPE_DOMAIN = 'aion.governed-action-envelope.v1';

export function hashActionPayload(payload: unknown): string {
  return canonicalHash(payload, ACTION_PAYLOAD_DOMAIN);
}

/** Hash of the action alone. Accepts an envelope and ignores its extra fields. */
export function hashGovernedAction(action: GovernedAction): string {
  return canonicalHash(
    GovernedAction.strip().parse(action),
    GOVERNED_ACTION_DOMAIN,
  );
}

/**
 * The bytes that are signed: the domain tag, one LF, then the canonical JSON of
 * every envelope field except `signature`, as UTF-8.
 */
export function governedActionSigningBytes(
  envelope: UnsignedGovernedActionEnvelope,
): Uint8Array {
  const unsigned = UnsignedGovernedActionEnvelope.strip().parse(envelope);
  return new TextEncoder().encode(
    `${GOVERNED_ACTION_ENVELOPE_DOMAIN}\n${canonicalJson(unsigned)}`,
  );
}

/**
 * What an existing Command would execute. The command name, tool and service
 * are included: swapping one changes the effect as surely as the payload does.
 */
export function commandActionPayload(command: Command): Record<string, unknown> {
  return {
    name: command.name,
    toolId: command.toolId ?? null,
    serviceKey: command.serviceKey ?? null,
    payload: command.payload,
  };
}

/**
 * Map an existing Command — which is also what `ApprovalRequest.command`
 * stores — onto a GovernedAction. Throws when the command lacks a tenant or
 * mission, or names two tenants. The caller supplies what a Command lacks.
 */
export function governedActionFromCommand(
  command: Command,
  input: Pick<
    GovernedAction,
    'actionId' | 'resourceRef' | 'environment' | 'policyVersion'
  >,
): GovernedAction {
  const { actor } = command;
  const isAgent = actor.actorType === 'agent';
  const tenants = new Set(
    [
      command.tenantId,
      command.resourceTenantId,
      isAgent ? actor.tenantId : undefined,
    ].filter((t) => t !== undefined),
  );
  if (tenants.size > 1) throw new Error('command names more than one tenant');
  return GovernedAction.parse({
    ...input,
    executionId: command.executionId ?? null,
    tenantId: [...tenants][0],
    actorKind: IDENTITY_KIND_BY_ACTOR_TYPE[actor.actorType],
    actorRef: isAgent ? (actor.agentUri ?? actor.agentId) : actor.actorId,
    missionId: command.missionId,
    capability: command.capability,
    payloadHash: hashActionPayload(commandActionPayload(command)),
  });
}

/**
 * Public facts about a signing key; never key material.
 *
 * Rotation: set `retiredAt` on the old key. Envelopes issued before it stay
 * valid until they expire; later ones are refused. Compromise: set `revoked`,
 * which refuses everything, because a thief also controls `issuedAt`.
 */
export const EnvelopeKeyRecord = z
  .object({
    keyId: z.string().min(1),
    /** '*' has to be written out, as on a policy rule. */
    tenants: z.union([z.literal('*'), z.array(z.string().min(1)).min(1)]),
    environment: RegistryEnvironment,
    activeFrom: z.string().datetime(),
    retiredAt: z.string().datetime().nullable(),
    revoked: z.boolean(),
  })
  .strict();
export type EnvelopeKeyRecord = z.infer<typeof EnvelopeKeyRecord>;

export const VerifyGovernedActionRequest = z
  .object({
    envelope: GovernedActionEnvelope,
    /** What the enforcement point itself established, not the caller's claim. */
    request: KernelRequest,
    executionId: ExecutionId.nullable(),
    /** The payload about to be executed. */
    payload: z.unknown(),
  })
  .strict();
export type VerifyGovernedActionRequest = z.infer<
  typeof VerifyGovernedActionRequest
>;

export const ENVELOPE_REASON_CODES = [
  'malformed_envelope',
  'envelope_misconfigured',
  'key_unavailable',
  'unknown_key',
  'key_not_valid',
  'signature_invalid',
  'wrong_audience',
  'stale_identity',
  'tenant_mismatch',
  'environment_mismatch',
  'scope_mismatch',
  'stale_policy',
  'payload_mismatch',
  'not_yet_valid',
  'expired',
  'lifetime_exceeded',
  'nonce_unavailable',
  'replayed',
] as const;
export const EnvelopeReasonCode = z.enum(ENVELOPE_REASON_CODES);
export type EnvelopeReasonCode = z.infer<typeof EnvelopeReasonCode>;

/**
 * On success, `payload` is a private copy of what was hashed. Execute that
 * copy: the object passed in may have changed since.
 */
export type GovernedActionCheck = GovernanceCheck<
  EnvelopeReasonCode,
  { envelope: GovernedActionEnvelope; actionHash: string; payload: unknown }
>;

export type IssueEnvelopeCheck = GovernanceCheck<
  'malformed_envelope' | 'envelope_misconfigured' | 'signing_failed',
  { envelope: GovernedActionEnvelope }
>;
