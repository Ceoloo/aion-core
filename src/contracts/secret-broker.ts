import { z } from 'zod';
import { RegistryEnvironment } from './agent-registry.js';
import { Capability } from './capability.js';
import { ExecutionId, MissionId } from './identifiers.js';
import {
  GovernedResourceRef,
  IdentityKind,
  KernelRequest,
  VerifiedActor,
  type GovernanceCheck,
} from './policy-kernel.js';

/**
 * Secret Broker contract (AIO-174, RFC-SEC-010 — PROPOSED, not wired in).
 *
 * An agent never receives a secret. Runtime gets a {@link CredentialHandle},
 * which is only a name for a short, scoped permission, and asks the broker to
 * run a named operation with it. The secret stays inside the broker.
 *
 * Every shape here is metadata and safe to log. None has a field that could
 * hold a secret value.
 */

/** Same `vault:<key>` form as `HarnessEnvRef.from`. A name, not a value. */
export const SecretRef = z.string().regex(/^vault:[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/);
export type SecretRef = z.infer<typeof SecretRef>;

/** Branded handle id (`crh_…`). Knowing it is not enough to use it. */
export const CredentialHandleId = z
  .string()
  .min(5)
  .refine((value) => value.startsWith('crh_'), {
    message: 'CredentialHandleId must start with "crh_"',
  })
  .brand('CredentialHandleId');
export type CredentialHandleId = z.infer<typeof CredentialHandleId>;

/** Name of an operation the broker was built with. */
export const BrokerOperationName = z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/);

export const CredentialHandle = z
  .object({
    handleId: CredentialHandleId,
    secretRef: SecretRef,
    operation: BrokerOperationName,
    tenantId: z.string().min(1),
    environment: RegistryEnvironment,
    missionId: MissionId,
    executionId: ExecutionId,
    actorKind: IdentityKind,
    actorRef: z.string().min(1),
    capability: Capability,
    resourceRef: GovernedResourceRef,
    issuedAt: z.string().datetime(),
    /** Exclusive. */
    expiresAt: z.string().datetime(),
  })
  .strict();
export type CredentialHandle = z.infer<typeof CredentialHandle>;

export const IssueCredentialRequest = z
  .object({
    request: KernelRequest,
    executionId: ExecutionId,
    secretRef: SecretRef,
    operation: BrokerOperationName,
    /** Asking for more than the broker's limit is refused, not shortened. */
    ttlMs: z.number().int().positive(),
  })
  .strict();
export type IssueCredentialRequest = z.infer<typeof IssueCredentialRequest>;

export const UseCredentialRequest = z
  .object({
    handleId: CredentialHandleId,
    /** Re-established by the enforcement point for this use. */
    request: KernelRequest,
    executionId: ExecutionId,
    /** Operation input. Must not contain secrets; it is never recorded. */
    input: z.unknown(),
  })
  .strict();
export type UseCredentialRequest = z.infer<typeof UseCredentialRequest>;

export const RevokeCredentialRequest = z
  .object({
    handleId: CredentialHandleId,
    tenantId: z.string().min(1),
    revokedBy: VerifiedActor,
  })
  .strict();
export type RevokeCredentialRequest = z.infer<typeof RevokeCredentialRequest>;

export const SECRET_BROKER_REASON_CODES = [
  'malformed_request',
  'broker_misconfigured',
  'stale_identity',
  'tenant_mismatch',
  'environment_mismatch',
  'not_authorized',
  'authorization_unavailable',
  'unknown_secret',
  'unknown_operation',
  'lifetime_exceeded',
  'unknown_handle',
  'scope_mismatch',
  'handle_expired',
  'handle_revoked',
  'operation_failed',
  'secret_in_output',
] as const;
export const SecretBrokerReasonCode = z.enum(SECRET_BROKER_REASON_CODES);
export type SecretBrokerReasonCode = z.infer<typeof SecretBrokerReasonCode>;

/** Metadata-only audit record: what was asked, for what, and what came of it. */
export const SecretBrokerRecord = z
  .object({
    event: z.enum(['issue', 'use', 'revoke']),
    outcome: z.union([z.literal('ok'), SecretBrokerReasonCode]),
    at: z.string().datetime(),
    /** Null when the input could not be read. */
    tenantId: z.string().min(1).nullable(),
    actorRef: z.string().min(1).nullable(),
    executionId: ExecutionId.nullable(),
    handleId: CredentialHandleId.nullable(),
    secretRef: SecretRef.nullable(),
  })
  .strict();
export type SecretBrokerRecord = z.infer<typeof SecretBrokerRecord>;

export type IssueCredentialResult = GovernanceCheck<
  SecretBrokerReasonCode,
  { handle: CredentialHandle }
>;
export type UseCredentialResult = GovernanceCheck<
  SecretBrokerReasonCode,
  { output: unknown }
>;
export type RevokeCredentialResult = GovernanceCheck<
  SecretBrokerReasonCode,
  /** `replayed`: it was already revoked. */
  { replayed: boolean }
>;
