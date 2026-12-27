import type { z } from 'zod';
import {
  authorityAllowsRisk,
  authorityGrantsCapability,
  authorityIsActive,
  authoritySubsumes,
  principalChainContinues,
} from '../contracts/authority.js';
import { PRINCIPAL_KINDS_BY_IDENTITY_KIND } from '../contracts/identity-registry.js';
import {
  ExplicitDelegatedAuthority,
  MissionAuthority,
  MissionAuthorityRequest,
  missionAuthoritySubsumes,
  type MissionAuthorityCheck,
  type MissionReasonCode,
} from '../contracts/mission-authority.js';
import { Mission } from '../contracts/mission.js';
import type { Clock } from '../observability/clock.js';
import {
  readClock,
  requestProblem,
  safeLookup,
  type GovernanceLookup,
} from './governance-support.js';

export interface MissionAuthorityDeps {
  clock: Clock;
  /** Existing Mission record; only `active` missions authorize work. */
  lookupMission: GovernanceLookup<{ tenantId: string; missionId: string }>;
  lookupMissionAuthority: GovernanceLookup<{ tenantId: string; authorityId: string }>;
  /** The sponsor's own root DelegatedAuthority — the mission's ceiling. */
  lookupSponsorAuthority: GovernanceLookup<{ tenantId: string; authorityId: string }>;
  /**
   * Spend already recorded against one authority, INCLUDING its descendants'.
   * Zero must be returned explicitly. Reserving atomically is the caller's job.
   */
  lookupSpend: GovernanceLookup<{ tenantId: string; authorityId: string }>;
  /**
   * Is this approval granted, current, not self-approved and bound to exactly
   * this mission authority? Only literal `true` counts. RFC-SEC-008 owns the
   * answer; this module does not interpret approval records.
   */
  verifyApproval: GovernanceLookup<{
    tenantId: string;
    missionId: string;
    authorityId: string;
    approvalId: string;
  }>;
}

const REASON_TEXT: Record<MissionReasonCode, string> = {
  malformed_request: 'the mission request is malformed',
  clock_unavailable: 'the clock is unusable',
  authority_unavailable: 'mission or authority records could not be read',
  unknown_authority: 'the mission or an authority in the chain does not exist',
  malformed_authority: 'a mission or authority record is malformed',
  stale_identity: 'the actor verification is expired or not yet valid',
  tenant_mismatch: 'actor, resource and authority are not in the same tenant',
  environment_mismatch: 'the authority is for another environment',
  mission_mismatch: 'the authority is for another mission',
  mission_inactive: 'the mission is not active',
  actor_mismatch: 'the authority is held by another actor',
  authority_revoked: 'an authority in the chain is not active',
  mission_not_started: 'an authority in the chain is not yet valid',
  mission_expired: 'an authority in the chain has expired',
  unauthorized_delegation: 'the delegation chain is not a valid lineage',
  authority_escalation: 'an authority exceeds the one it derives from',
  capability_out_of_scope: 'the capability is outside the authority',
  resource_out_of_scope: 'the resource is outside the authority',
  data_class_out_of_scope: 'a data class is outside the authority',
  tool_out_of_scope: 'the tool is outside the authority',
  company_out_of_scope: 'the company is outside the authority',
  risk_exceeded: 'the risk exceeds the authority ceiling',
  approval_missing: 'a required approval is absent or not verified',
  spend_unavailable: 'recorded spend could not be read',
  budget_exceeded: 'the cost exceeds the remaining budget',
};

class Refusal extends Error {
  constructor(readonly reasonCode: MissionReasonCode) {
    super(reasonCode);
  }
}

async function load<T extends z.ZodTypeAny, Key>(
  schema: T,
  lookup: GovernanceLookup<Key>,
  key: Key,
): Promise<z.infer<T>> {
  const found = await safeLookup(lookup, key);
  if (!found.ok) throw new Refusal('authority_unavailable');
  if (found.value == null) throw new Refusal('unknown_authority');
  const parsed = schema.safeParse(found.value);
  if (!parsed.success) throw new Refusal('malformed_authority');
  return parsed.data as z.infer<T>;
}

function requireThat(ok: boolean, reasonCode: MissionReasonCode): void {
  if (!ok) throw new Refusal(reasonCode);
}

async function check(
  input: unknown,
  deps: MissionAuthorityDeps,
): Promise<{ authority: MissionAuthority; expiresAt: string }> {
  const parsed = MissionAuthorityRequest.safeParse(input);
  if (!parsed.success) throw new Refusal('malformed_request');
  const { request, missionAuthorityId, estimatedCost, riskLevel, toolId, companyId } =
    parsed.data;
  const { tenantId, missionId, actor, resource } = request;

  // ── Load the whole chain, leaf to root, then the sponsor's own authority ──
  const mission = await load(Mission, deps.lookupMission, { tenantId, missionId });
  const loadLink = async (authorityId: string): Promise<MissionAuthority> => {
    const link = await load(MissionAuthority, deps.lookupMissionAuthority, {
      tenantId,
      authorityId,
    });
    requireThat(link.delegation.authorityId === authorityId, 'malformed_authority');
    return link;
  };
  const leaf = await loadLink(missionAuthorityId);
  const chain = [leaf];
  let root = leaf;
  // Depth must fall by exactly one per hop, so this ends within the depth limit.
  while (root.delegationDepth > 0) {
    const parent = await loadLink(root.delegation.parentAuthorityId!);
    requireThat(
      parent.delegationDepth === root.delegationDepth - 1,
      'unauthorized_delegation',
    );
    chain.push(parent);
    root = parent;
  }
  const sponsorId = root.delegation.parentAuthorityId!;
  const sponsor = await load(
    ExplicitDelegatedAuthority,
    deps.lookupSponsorAuthority,
    { tenantId, authorityId: sponsorId },
  );
  requireThat(sponsor.authorityId === sponsorId, 'malformed_authority');

  for (const { approval, delegation } of chain) {
    if (!approval.required) continue;
    requireThat(approval.approvalId !== undefined, 'approval_missing');
    const verified = await safeLookup(deps.verifyApproval, {
      tenantId,
      missionId,
      authorityId: delegation.authorityId,
      approvalId: approval.approvalId!,
    });
    requireThat(verified.ok && verified.value === true, 'approval_missing');
  }

  const spent: number[] = [];
  for (const { authorityId } of [...chain.map((l) => l.delegation), sponsor]) {
    const found = await safeLookup(deps.lookupSpend, { tenantId, authorityId });
    const value = found.ok ? found.value : undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Refusal('spend_unavailable');
    }
    spent.push(value);
  }

  // ── Decide. The clock is read last, so time spent loading counts ──────────
  const nowMs = readClock(deps.clock);
  if (nowMs === undefined) throw new Refusal('clock_unavailable');
  const now = new Date(nowMs).toISOString();

  const problem = requestProblem(request, nowMs);
  if (problem) throw new Refusal(problem);
  requireThat(mission.missionId === missionId, 'mission_mismatch');
  requireThat(mission.status === 'active', 'mission_inactive');
  requireThat(leaf.missionId === missionId, 'mission_mismatch');
  requireThat(leaf.delegation.tenantId === tenantId, 'tenant_mismatch');
  requireThat(leaf.environment === request.environment, 'environment_mismatch');
  requireThat(
    actor.actorKind === 'agent' && leaf.delegation.subject.ref === actor.actorRef,
    'actor_mismatch',
  );

  for (const link of chain) {
    requireThat(link.delegation.status === 'active', 'authority_revoked');
    requireThat(Date.parse(link.startsAt) <= nowMs, 'mission_not_started');
    requireThat(nowMs < Date.parse(link.delegation.expiresAt!), 'mission_expired');
  }
  requireThat(sponsor.status === 'active', 'authority_revoked');
  requireThat(authorityIsActive(sponsor, now), 'mission_expired');

  chain.slice(1).forEach((parent, i) => {
    requireThat(
      missionAuthoritySubsumes(parent, chain[i]!).ok,
      'authority_escalation',
    );
  });
  // The sponsor's record must be a root: a further parent is not walked here,
  // so its revocation could not be seen.
  requireThat(
    sponsor.parentAuthorityId === undefined &&
      sponsor.principalChain.length === 1 &&
      sponsor.subject.ref === root.sponsorRef &&
      (PRINCIPAL_KINDS_BY_IDENTITY_KIND.human as readonly string[]).includes(
        sponsor.subject.kind,
      ) &&
      principalChainContinues(sponsor, root.delegation),
    'unauthorized_delegation',
  );
  requireThat(authoritySubsumes(sponsor, root.delegation).ok, 'authority_escalation');

  // The leaf is the narrowest link, so its scope is the effective scope.
  const { delegation } = leaf;
  requireThat(
    authorityGrantsCapability(delegation, request.capability),
    'capability_out_of_scope',
  );
  requireThat(
    leaf.resourceRefs.includes(resource.resourceRef),
    'resource_out_of_scope',
  );
  requireThat(
    resource.dataClasses.every((c) => delegation.dataScopes.includes(c)),
    'data_class_out_of_scope',
  );
  requireThat(
    toolId === undefined || delegation.tools.includes(toolId),
    'tool_out_of_scope',
  );
  requireThat(
    delegation.companyId === undefined || delegation.companyId === companyId,
    'company_out_of_scope',
  );
  requireThat(authorityAllowsRisk(delegation, riskLevel), 'risk_exceeded');

  // Every ancestor's budget binds, so siblings cannot overspend together.
  [...chain.map((l) => l.delegation), sponsor].forEach(({ budget }, i) => {
    requireThat(
      budget === undefined || spent[i]! + estimatedCost <= budget,
      'budget_exceeded',
    );
  });

  const ends = [
    actor.expiresAt,
    ...chain.map((l) => l.delegation.expiresAt!),
    ...(sponsor.expiresAt ? [sponsor.expiresAt] : []),
  ].map((iso) => Date.parse(iso));
  return { authority: leaf, expiresAt: new Date(Math.min(...ends)).toISOString() };
}

/**
 * May this actor act under this mission authority, here, now, at this cost
 * (AIO-168)? Every link up to the sponsor is re-checked, so revoking or
 * expiring any ancestor stops all of its descendants.
 */
export async function evaluateMissionAuthority(
  input: unknown,
  deps: MissionAuthorityDeps,
): Promise<MissionAuthorityCheck> {
  try {
    return { allowed: true, ...(await check(input, deps)) };
  } catch (error) {
    const reasonCode =
      error instanceof Refusal ? error.reasonCode : 'malformed_authority';
    return { allowed: false, reasonCode, reason: REASON_TEXT[reasonCode] };
  }
}
