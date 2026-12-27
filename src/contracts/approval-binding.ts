import { z } from 'zod';
import { RegistryEnvironment } from './agent-registry.js';
import { AuthorityId } from './authority.js';
import { canonicalHash } from './canonical-json.js';
import { Capability } from './capability.js';
import {
  GovernedAction,
  GovernedActionId,
  Sha256Hex,
} from './governed-action.js';
import { ApprovalId, MissionId } from './identifiers.js';
import { MissionAuthority } from './mission-authority.js';
import {
  GovernedResourceRef,
  IdentityKind,
  KernelObligation,
  type GovernanceCheck,
} from './policy-kernel.js';

/**
 * Approval Contract V1 (AIO-172, RFC-SEC-008 — PROPOSED, not wired in).
 *
 * Not a second approval record. `ApprovalRequest` stays the gate, and an
 * {@link ApprovalBinding} shares its `approvalId`, adding what the gate cannot
 * express: the exact hash approved, a quorum, a use limit and the policy
 * version. `ApprovalGate` and `PolicyEngine` do not read it.
 */

/** Ceiling on bounded reuse. A larger need is a new approval. */
export const APPROVAL_MAX_USES_LIMIT = 100;

export const ApprovalSubject = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('action'),
      actionId: GovernedActionId,
      /** `hashGovernedAction`: covers payload, actor, scope and execution. */
      actionHash: Sha256Hex,
      /** Repeated from the action so an approver can see the scope. */
      capability: Capability,
      resourceRef: GovernedResourceRef,
      /** 1 = single use. Reuse is only ever for the identical action. */
      maxUses: z.number().int().min(1).max(APPROVAL_MAX_USES_LIMIT),
    })
    .strict(),
  z
    .object({
      /**
       * A standing approval of one mission authority. It is read on every
       * action, so it has no use count: the authority's own hash, budget and
       * expiry bound it instead.
       */
      kind: z.literal('mission_authority'),
      authorityId: AuthorityId,
      authorityHash: Sha256Hex,
    })
    .strict(),
]);
export type ApprovalSubject = z.infer<typeof ApprovalSubject>;

/** Immutable. Changing any field changes its hash and voids every vote. */
export const ApprovalBinding = z
  .object({
    approvalId: ApprovalId,
    tenantId: z.string().min(1),
    missionId: MissionId,
    environment: RegistryEnvironment,
    subject: ApprovalSubject,
    policyVersion: z.string().min(1),
    requestedByKind: IdentityKind,
    requestedByRef: z.string().min(1),
    /** Number of DISTINCT authorized approvers. */
    requiredApprovers: z.number().int().min(1),
    /** Written out, never defaulted. The policy setting must agree as well. */
    selfApprovalAllowed: z.boolean(),
    createdAt: z.string().datetime(),
    /** Exclusive. */
    expiresAt: z.string().datetime(),
  })
  .strict()
  .refine((b) => Date.parse(b.createdAt) < Date.parse(b.expiresAt), {
    message: 'expiresAt must be after createdAt',
  });
export type ApprovalBinding = z.infer<typeof ApprovalBinding>;

/**
 * One approver's decision. Runtime writes it from an authenticated session;
 * a UI submits through Runtime and never writes one itself.
 */
export const ApprovalVote = z
  .object({
    approvalId: ApprovalId,
    /** {@link hashApprovalBinding} of exactly what the approver was shown. */
    bindingHash: Sha256Hex,
    approve: z.boolean(),
    /** As on the existing gate, only a human decides. */
    decidedByKind: z.literal('human'),
    /** Canonical `identityRef`, so one person cannot count twice. */
    decidedByRef: z.string().min(1),
    decidedAt: z.string().datetime(),
  })
  .strict();
export type ApprovalVote = z.infer<typeof ApprovalVote>;

export const APPROVAL_BINDING_DOMAIN = 'aion.approval-binding.v1';
export const MISSION_AUTHORITY_DOMAIN = 'aion.mission-authority.v1';

export function hashApprovalBinding(binding: ApprovalBinding): string {
  return canonicalHash(ApprovalBinding.parse(binding), APPROVAL_BINDING_DOMAIN);
}

/** Any later change to the authority, even its status, voids the approval. */
export function hashMissionAuthority(authority: MissionAuthority): string {
  return canonicalHash(
    MissionAuthority.parse(authority),
    MISSION_AUTHORITY_DOMAIN,
  );
}

export const ActionApprovalRequest = z
  .object({
    approvalId: ApprovalId,
    /** The action about to run, rebuilt by the enforcement point. */
    action: GovernedAction,
    /** From the policy decision: a binding may ask for more, never for less. */
    obligations: z.array(KernelObligation),
  })
  .strict();
export type ActionApprovalRequest = z.infer<typeof ActionApprovalRequest>;

export const APPROVAL_REASON_CODES = [
  'malformed_request',
  'approval_misconfigured',
  'approval_unavailable',
  'unknown_approval',
  'malformed_approval',
  'tenant_mismatch',
  'scope_mismatch',
  'subject_altered',
  'stale_policy',
  'not_yet_valid',
  'expired',
  'quorum_too_low',
  'vote_altered',
  'rejected',
  'self_approved',
  'unauthorized_approver',
  'quorum_not_met',
  'use_unavailable',
  'already_used',
] as const;
export const ApprovalReasonCode = z.enum(APPROVAL_REASON_CODES);
export type ApprovalReasonCode = z.infer<typeof ApprovalReasonCode>;

export type ApprovalCheck = GovernanceCheck<
  ApprovalReasonCode,
  {
    binding: ApprovalBinding;
    bindingHash: string;
    /** Sorted and distinct. */
    approverRefs: string[];
  }
>;
