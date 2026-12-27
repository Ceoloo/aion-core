import { z } from 'zod';
import { RegistryEnvironment } from './agent-registry.js';
import { AuthorityId } from './authority.js';
import { Capability } from './capability.js';
import { ExecutionId, MissionId } from './identifiers.js';
import {
  GovernedResourceRef,
  IdentityKind,
  KernelDecisionId,
  KernelDecisionKind,
  KernelObligation,
  KernelRequest,
  VerifiedActor,
  type GovernanceCheck,
} from './policy-kernel.js';

/**
 * Capability Grant contract (AIO-170, RFC-SEC-006 — PROPOSED, not wired in).
 *
 * Not an {@link AutonomyGrant}: that one may waive an approval on evidence of
 * past performance. A CapabilityGrant waives nothing. It is one exact scope
 * that must hold IN ADDITION to a policy decision.
 *
 * A grant is immutable. Revocation is a separate receipt, so "revoked" is a
 * fact with an author and a time rather than an edited status field.
 */

/** Branded grant id (`cgr_…`; `agr_…` is an AutonomyGrant). */
export const CapabilityGrantId = z
  .string()
  .min(5)
  .refine((value) => value.startsWith('cgr_'), {
    message: 'CapabilityGrantId must start with "cgr_"',
  })
  .brand('CapabilityGrantId');
export type CapabilityGrantId = z.infer<typeof CapabilityGrantId>;

/** Branded revocation receipt id (`cgrv_…`). */
export const CapabilityGrantRevocationId = z
  .string()
  .min(6)
  .refine((value) => value.startsWith('cgrv_'), {
    message: 'CapabilityGrantRevocationId must start with "cgrv_"',
  })
  .brand('CapabilityGrantRevocationId');
export type CapabilityGrantRevocationId = z.infer<
  typeof CapabilityGrantRevocationId
>;

export const CapabilityGrant = z
  .object({
    grantId: CapabilityGrantId,
    actorKind: IdentityKind,
    actorRef: z.string().min(1),
    tenantId: z.string().min(1),
    missionId: MissionId,
    /** Mission authority this was issued under; checked by AIO-168, not here. */
    missionAuthorityId: AuthorityId,
    capability: Capability,
    resourceRef: GovernedResourceRef,
    environment: RegistryEnvironment,
    /** Policy version at issue; the grant goes stale when policy moves on. */
    policyVersion: z.string().min(1),
    /** Added to whatever the policy requires; never a replacement for it. */
    obligations: z.array(KernelObligation),
    issuedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
  })
  .strict()
  .refine((g) => Date.parse(g.issuedAt) < Date.parse(g.expiresAt), {
    message: 'expiresAt must be after issuedAt',
  });
export type CapabilityGrant = z.infer<typeof CapabilityGrant>;

/** The audit receipt. Its existence is what makes a grant revoked. */
export const CapabilityGrantRevocation = z
  .object({
    revocationId: CapabilityGrantRevocationId,
    grantId: CapabilityGrantId,
    tenantId: z.string().min(1),
    revokedByKind: IdentityKind,
    revokedByRef: z.string().min(1),
    reason: z.string().min(1),
    revokedAt: z.string().datetime(),
  })
  .strict();
export type CapabilityGrantRevocation = z.infer<
  typeof CapabilityGrantRevocation
>;

export const CapabilityGrantRequest = z
  .object({
    request: KernelRequest,
    grantId: CapabilityGrantId,
    /** One execution may use a grant once. */
    executionId: ExecutionId,
  })
  .strict();
export type CapabilityGrantRequest = z.infer<typeof CapabilityGrantRequest>;

export const RevokeCapabilityGrantRequest = z
  .object({
    grantId: CapabilityGrantId,
    tenantId: z.string().min(1),
    revokedBy: VerifiedActor,
    reason: z.string().min(1),
  })
  .strict();
export type RevokeCapabilityGrantRequest = z.infer<
  typeof RevokeCapabilityGrantRequest
>;

export const CAPABILITY_GRANT_REASON_CODES = [
  'granted',
  'obligation_required',
  'malformed_request',
  'clock_unavailable',
  'policy_denied',
  'grant_unavailable',
  'unknown_grant',
  'malformed_grant',
  'tenant_mismatch',
  'scope_mismatch',
  'stale_grant',
  'grant_revoked',
  'revocation_unavailable',
  'duplicate_execution',
  'use_unavailable',
] as const;
export const CapabilityGrantReasonCode = z.enum(CAPABILITY_GRANT_REASON_CODES);
export type CapabilityGrantReasonCode = z.infer<
  typeof CapabilityGrantReasonCode
>;

/** Same decision vocabulary as the kernel: only ALLOW means "go". */
export const CapabilityGrantDecision = z
  .object({
    decision: KernelDecisionKind,
    reasonCode: CapabilityGrantReasonCode,
    reason: z.string().min(1),
    /** Policy obligations plus the grant's own; ALL must be met. */
    obligations: z.array(KernelObligation),
    grantId: CapabilityGrantId.nullable(),
    executionId: ExecutionId.nullable(),
    /** The kernel decision this rests on; null only if the kernel never ran. */
    kernelDecisionId: KernelDecisionId.nullable(),
    /** Null on DENY. Otherwise the earlier of grant and policy expiry. */
    expiresAt: z.string().datetime().nullable(),
  })
  .strict();
export type CapabilityGrantDecision = z.infer<typeof CapabilityGrantDecision>;

export const REVOCATION_REASON_CODES = [
  'malformed_request',
  'revocation_misconfigured',
  'grant_unavailable',
  'unknown_grant',
  'malformed_grant',
  'tenant_mismatch',
  'stale_identity',
  'revocation_unavailable',
  'malformed_revocation',
] as const;
export const RevocationReasonCode = z.enum(REVOCATION_REASON_CODES);
export type RevocationReasonCode = z.infer<typeof RevocationReasonCode>;

/** `replayed` means the grant was already revoked; the first receipt stands. */
export type CapabilityGrantRevocationResult = GovernanceCheck<
  RevocationReasonCode,
  { receipt: CapabilityGrantRevocation; replayed: boolean }
>;
