import { z } from 'zod';
import { RegistryEnvironment } from './agent-registry.js';
import {
  AuthorityId,
  AuthorityStatus,
  DelegatedAuthority,
  type Principal,
  attenuateAuthority,
  authoritySubsumes,
  principalChainContinues,
  type AttenuateAuthorityInput,
  type AuthoritySubsetResult,
} from './authority.js';
import { PRINCIPAL_KINDS_BY_IDENTITY_KIND } from './identity-registry.js';
import { ApprovalId, MissionId, ToolId } from './identifiers.js';
import {
  GovernedResourceRef,
  KernelRequest,
  type GovernanceCheck,
} from './policy-kernel.js';
import { RiskLevel } from './risk.js';

/**
 * Mission Authority contract (AIO-168, RFC-SEC-004 — PROPOSED, not wired in).
 *
 * Composes the existing {@link DelegatedAuthority} — which already carries
 * subject, tenant, capabilities, budget, risk ceiling, expiry, status and the
 * `authority(child) ⊆ authority(parent)` rule — and adds what a mission needs:
 * the mission, its sponsor, exact resources, one environment, a start, a
 * delegation depth and an approval requirement.
 *
 * Data classification is the existing `dataScopes` / `resourceDataClasses`
 * vocabulary; no new classification scale is introduced.
 */

/** DelegatedAuthority with nothing assumed: no default status, no typos. */
export const ExplicitDelegatedAuthority = DelegatedAuthority.extend({
  status: AuthorityStatus,
}).strict();
export type ExplicitDelegatedAuthority = z.infer<
  typeof ExplicitDelegatedAuthority
>;

/** Hard limit on delegation hops below the mission's first agent. */
export const MISSION_DELEGATION_DEPTH_LIMIT = 8;

const isAgentPrincipal = (p: Principal): boolean =>
  (PRINCIPAL_KINDS_BY_IDENTITY_KIND.agent as readonly string[]).includes(p.kind);

export const MissionAuthority = z
  .object({
    missionId: MissionId,
    /** `identityRef` of the accountable human, who heads the principal chain. */
    sponsorRef: z.string().min(1),
    environment: RegistryEnvironment,
    /** Exact resources; no wildcard is representable. */
    resourceRefs: z.array(GovernedResourceRef).min(1),
    startsAt: z.string().datetime(),
    /** 0 for the agent the sponsor authorized, +1 per delegation. */
    delegationDepth: z.number().int().min(0),
    maxDelegationDepth: z
      .number()
      .int()
      .min(0)
      .max(MISSION_DELEGATION_DEPTH_LIMIT),
    approval: z
      .object({ required: z.boolean(), approvalId: ApprovalId.optional() })
      .strict(),
    /** Its `authorityId` is this mission authority's id. */
    delegation: ExplicitDelegatedAuthority,
  })
  .strict()
  .refine((m) => m.delegationDepth <= m.maxDelegationDepth, {
    message: 'delegationDepth exceeds maxDelegationDepth',
  })
  .refine((m) => isAgentPrincipal(m.delegation.subject), {
    message: 'a mission authority is held by an agent',
  })
  .refine((m) => m.delegation.parentAuthorityId !== undefined, {
    message: 'a mission authority must derive from a parent authority',
  })
  .refine((m) => m.delegation.capabilities.length > 0, {
    message: 'capabilities must not be empty',
  })
  // Optional on DelegatedAuthority (omitted = unbounded); a mission is bounded.
  .refine((m) => Number.isFinite(m.delegation.budget), {
    message: 'a finite budget is required',
  })
  .refine(
    (m) =>
      m.delegation.expiresAt !== undefined &&
      Date.parse(m.startsAt) < Date.parse(m.delegation.expiresAt),
    { message: 'an expiry after startsAt is required' },
  );
export type MissionAuthority = z.infer<typeof MissionAuthority>;

export const MissionAuthorityRequest = z
  .object({
    request: KernelRequest,
    missionAuthorityId: AuthorityId,
    riskLevel: RiskLevel,
    estimatedCost: z.number().finite().nonnegative(),
    toolId: ToolId.optional(),
    companyId: z.string().min(1).optional(),
  })
  .strict();
export type MissionAuthorityRequest = z.infer<typeof MissionAuthorityRequest>;

export const MISSION_REASON_CODES = [
  'malformed_request',
  'clock_unavailable',
  'authority_unavailable',
  'unknown_authority',
  'malformed_authority',
  'stale_identity',
  'tenant_mismatch',
  'environment_mismatch',
  'mission_mismatch',
  'mission_inactive',
  'actor_mismatch',
  'authority_revoked',
  'mission_not_started',
  'mission_expired',
  'unauthorized_delegation',
  'authority_escalation',
  'capability_out_of_scope',
  'resource_out_of_scope',
  'data_class_out_of_scope',
  'tool_out_of_scope',
  'company_out_of_scope',
  'risk_exceeded',
  'approval_missing',
  'spend_unavailable',
  'budget_exceeded',
] as const;
export const MissionReasonCode = z.enum(MISSION_REASON_CODES);
export type MissionReasonCode = z.infer<typeof MissionReasonCode>;

/** On success, the authority used and when the whole chain stops being valid. */
export type MissionAuthorityCheck = GovernanceCheck<
  MissionReasonCode,
  { authority: MissionAuthority; expiresAt: string }
>;

/**
 * `mission(child) ⊆ mission(parent)`: everything {@link authoritySubsumes} and
 * {@link principalChainContinues} enforce, plus the mission-only dimensions.
 */
export function missionAuthoritySubsumes(
  parent: MissionAuthority,
  child: MissionAuthority,
): AuthoritySubsetResult {
  const { violations } = authoritySubsumes(parent.delegation, child.delegation);
  if (child.delegation.parentAuthorityId !== parent.delegation.authorityId) {
    violations.push('lineage: child does not name this parent');
  }
  if (!principalChainContinues(parent.delegation, child.delegation)) {
    violations.push('lineage: principal chain does not continue the parent');
  }
  if (child.missionId !== parent.missionId) violations.push('mission changed');
  if (child.sponsorRef !== parent.sponsorRef) violations.push('sponsor changed');
  if (child.environment !== parent.environment) {
    violations.push('environment changed');
  }
  if (child.resourceRefs.some((r) => !parent.resourceRefs.includes(r))) {
    violations.push('resource escalation: not held by parent');
  }
  if (!(Date.parse(child.startsAt) >= Date.parse(parent.startsAt))) {
    violations.push('lifetime escalation: child starts before parent');
  }
  if (child.delegationDepth !== parent.delegationDepth + 1) {
    violations.push('delegation depth is not parent depth + 1');
  }
  if (child.maxDelegationDepth > parent.maxDelegationDepth) {
    violations.push('delegation depth limit raised');
  }
  return { ok: violations.length === 0, violations };
}

export interface DelegateMissionInput
  extends Pick<
    AttenuateAuthorityInput,
    | 'subject'
    | 'grantReason'
    | 'capabilities'
    | 'tools'
    | 'dataScopes'
    | 'maxRiskLevel'
    | 'budget'
    | 'expiresAt'
  > {
  /** Explicit, so nothing here reads a global id source or clock. */
  authorityId: AuthorityId;
  createdAt: string;
  startsAt?: string;
  resourceRefs?: string[];
  maxDelegationDepth?: number;
  approval?: MissionAuthority['approval'];
}

/**
 * Derive a child mission authority. Uses {@link attenuateAuthority}, so an
 * over-broad request is narrowed to the parent; one that leaves nothing, or
 * that the parent's depth forbids, is refused. Whether the parent is still
 * valid is decided at evaluation time, on every link.
 */
export function delegateMissionAuthority(
  parent: MissionAuthority,
  input: DelegateMissionInput,
): GovernanceCheck<
  'unauthorized_delegation' | 'malformed_authority',
  { authority: MissionAuthority }
> {
  if (parent.delegationDepth >= parent.maxDelegationDepth) {
    return {
      allowed: false,
      reasonCode: 'unauthorized_delegation',
      reason: 'the parent may not delegate further',
    };
  }
  const {
    startsAt = parent.startsAt,
    resourceRefs = parent.resourceRefs,
    maxDelegationDepth = parent.maxDelegationDepth,
    approval = { required: false },
    ...delegation
  } = input;
  try {
    const authority = MissionAuthority.parse({
      missionId: parent.missionId,
      sponsorRef: parent.sponsorRef,
      environment: parent.environment,
      resourceRefs: resourceRefs.filter((r) => parent.resourceRefs.includes(r)),
      startsAt:
        Date.parse(startsAt) < Date.parse(parent.startsAt)
          ? parent.startsAt
          : startsAt,
      delegationDepth: parent.delegationDepth + 1,
      maxDelegationDepth: Math.min(maxDelegationDepth, parent.maxDelegationDepth),
      approval,
      delegation: attenuateAuthority(parent.delegation, delegation),
    });
    if (missionAuthoritySubsumes(parent, authority).ok) {
      return { allowed: true, authority };
    }
  } catch {
    // Invalid or empty result: refused below.
  }
  return {
    allowed: false,
    reasonCode: 'malformed_authority',
    reason: 'the requested delegation is invalid or leaves no scope',
  };
}
