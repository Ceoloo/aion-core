import {
  ActionApprovalRequest,
  ApprovalBinding,
  ApprovalVote,
  hashApprovalBinding,
  hashMissionAuthority,
  type ApprovalCheck,
  type ApprovalReasonCode,
  type ApprovalSubject,
} from '../contracts/approval-binding.js';
import { hashGovernedAction } from '../contracts/governed-action.js';
import { MissionAuthority } from '../contracts/mission-authority.js';
import type { KernelObligation } from '../contracts/policy-kernel.js';
import type { Clock } from '../observability/clock.js';
import type { MissionAuthorityDeps } from './mission-authority.js';
import {
  readClock,
  safeLookup,
  type GovernanceLookup,
} from './governance-support.js';

type ApprovalKey = { tenantId: string; approvalId: string };

export interface ApprovalEvaluatorDeps {
  clock: Clock;
  /** The stored {@link ApprovalBinding}; null when there is none. */
  lookupBinding: GovernanceLookup<ApprovalKey>;
  /** Every {@link ApprovalVote} for the approval, as an array. */
  lookupVotes: GovernanceLookup<ApprovalKey>;
  /**
   * Is this person, right now, an identity in good standing who may approve
   * this subject? Only literal `true` counts.
   */
  isAuthorizedApprover: GovernanceLookup<{
    tenantId: string;
    approverRef: string;
    binding: ApprovalBinding;
  }>;
  /**
   * Does current policy let people approve their own requests? Self-approval
   * needs this AND the binding to say so.
   */
  selfApprovalPermitted: boolean;
}

export interface ActionApprovalDeps extends ApprovalEvaluatorDeps {
  /**
   * Atomically record one use if fewer than `maxUses` are recorded. Resolves
   * to `true` only when this call recorded it, `false` when none are left.
   */
  claimUse: GovernanceLookup<
    ApprovalKey & { bindingHash: string; maxUses: number }
  >;
}

const REASON_TEXT: Record<ApprovalReasonCode, string> = {
  malformed_request: 'the approval check is malformed',
  approval_misconfigured: 'the clock is unusable',
  approval_unavailable: 'approval records could not be read',
  unknown_approval: 'the approval does not exist',
  malformed_approval: 'an approval record is malformed or not the one requested',
  tenant_mismatch: 'the approval belongs to another tenant',
  scope_mismatch: 'the approval is for something else',
  subject_altered: 'what was approved has changed since',
  stale_policy: 'the approval was given under another policy version',
  not_yet_valid: 'the approval or a vote is dated in the future',
  expired: 'the approval has expired',
  quorum_too_low: 'the approval asks for fewer approvers than policy requires',
  vote_altered: 'a vote was cast on different approval terms or outside its window',
  rejected: 'an approver rejected the request',
  self_approved: 'the requester, actor or sponsor approved their own request',
  unauthorized_approver: 'an approver is not authorized',
  quorum_not_met: 'not enough distinct approvers have approved',
  use_unavailable: 'prior use could not be confirmed',
  already_used: 'the approval has no uses left',
};

const refuse = (reasonCode: ApprovalReasonCode): ApprovalCheck => ({
  allowed: false,
  reasonCode,
  reason: REASON_TEXT[reasonCode],
});

interface Expected {
  approvalId: string;
  tenantId: string;
  missionId: string;
  environment: string;
  policyVersion: string;
  requiredApprovers: number;
  /** Refs that may not approve, beside whoever requested it. */
  selfRefs: string[];
  subjectProblem: (subject: ApprovalSubject) => ApprovalReasonCode | undefined;
}

async function checkApproval(
  expected: Expected,
  deps: ApprovalEvaluatorDeps,
): Promise<ApprovalCheck> {
  const { tenantId, approvalId } = expected;
  const key = { tenantId, approvalId };
  const [foundBinding, foundVotes] = await Promise.all([
    safeLookup(deps.lookupBinding, key),
    safeLookup(deps.lookupVotes, key),
  ]);
  if (!foundBinding.ok || !foundVotes.ok) return refuse('approval_unavailable');
  if (foundBinding.value == null) return refuse('unknown_approval');

  let binding: ApprovalBinding;
  let votes: ApprovalVote[];
  let bindingHash: string;
  try {
    binding = ApprovalBinding.parse(foundBinding.value);
    votes = ApprovalVote.array().parse(foundVotes.value);
    bindingHash = hashApprovalBinding(binding);
  } catch {
    return refuse('malformed_approval');
  }
  if (
    binding.approvalId !== approvalId ||
    votes.some((v) => v.approvalId !== approvalId)
  ) {
    return refuse('malformed_approval');
  }

  if (binding.tenantId !== tenantId) return refuse('tenant_mismatch');
  if (
    binding.missionId !== expected.missionId ||
    binding.environment !== expected.environment
  ) {
    return refuse('scope_mismatch');
  }
  const subjectProblem = expected.subjectProblem(binding.subject);
  if (subjectProblem) return refuse(subjectProblem);
  if (binding.policyVersion !== expected.policyVersion) {
    return refuse('stale_policy');
  }
  if (!(binding.requiredApprovers >= expected.requiredApprovers)) {
    return refuse('quorum_too_low');
  }

  const createdMs = Date.parse(binding.createdAt);
  const expiresMs = Date.parse(binding.expiresAt);
  const inWindow = (v: ApprovalVote): boolean => {
    const at = Date.parse(v.decidedAt);
    return createdMs <= at && at < expiresMs;
  };
  if (votes.some((v) => v.bindingHash !== bindingHash || !inWindow(v))) {
    return refuse('vote_altered');
  }
  // One rejection stops it, whoever else approved.
  if (votes.some((v) => !v.approve)) return refuse('rejected');

  const approverRefs = [...new Set(votes.map((v) => v.decidedByRef))].sort();
  const selfRefs = [binding.requestedByRef, ...expected.selfRefs];
  if (
    !(deps.selfApprovalPermitted === true && binding.selfApprovalAllowed) &&
    approverRefs.some((ref) => selfRefs.includes(ref))
  ) {
    return refuse('self_approved');
  }
  for (const approverRef of approverRefs) {
    const authorized = await safeLookup(deps.isAuthorizedApprover, {
      tenantId,
      approverRef,
      binding,
    });
    if (!authorized.ok) return refuse('approval_unavailable');
    if (authorized.value !== true) return refuse('unauthorized_approver');
  }
  if (approverRefs.length < binding.requiredApprovers) {
    return refuse('quorum_not_met');
  }

  // Read the clock after every lookup, so time spent waiting counts.
  const nowMs = readClock(deps.clock);
  if (nowMs === undefined) return refuse('approval_misconfigured');
  if (
    !(createdMs <= nowMs) ||
    votes.some((v) => !(Date.parse(v.decidedAt) <= nowMs))
  ) {
    return refuse('not_yet_valid');
  }
  if (!(nowMs < expiresMs)) return refuse('expired');
  return { allowed: true, binding, bindingHash, approverRefs };
}

/** How many distinct approvers a policy decision asks for; 1 at the least. */
export function approversRequiredBy(
  obligations: readonly KernelObligation[],
): number {
  return Math.max(
    1,
    ...obligations.map((o) => (o.kind === 'quorum' ? o.approvers : 1)),
  );
}

/**
 * Consume an approval for one exact action (AIO-172). Success means a use has
 * been recorded, so call it once per execution attempt, after every other
 * check. A refusal never records a use.
 */
export async function consumeActionApproval(
  input: unknown,
  deps: ActionApprovalDeps,
): Promise<ApprovalCheck> {
  let request: ActionApprovalRequest;
  let actionHash: string;
  try {
    request = ActionApprovalRequest.parse(input);
    actionHash = hashGovernedAction(request.action);
  } catch {
    return refuse('malformed_request');
  }
  const { approvalId, action, obligations } = request;
  let maxUses = 0;
  const check = await checkApproval(
    {
      approvalId,
      tenantId: action.tenantId,
      missionId: action.missionId,
      environment: action.environment,
      policyVersion: action.policyVersion,
      requiredApprovers: approversRequiredBy(obligations),
      selfRefs: [action.actorRef],
      subjectProblem: (subject) => {
        if (subject.kind !== 'action') return 'scope_mismatch';
        if (subject.actionId !== action.actionId) return 'scope_mismatch';
        maxUses = subject.maxUses;
        // The hash already covers scope; the readable copy must not disagree.
        return subject.actionHash === actionHash &&
          subject.capability === action.capability &&
          subject.resourceRef === action.resourceRef
          ? undefined
          : 'subject_altered';
      },
    },
    deps,
  );
  if (!check.allowed) return check;

  const claimed = await safeLookup(deps.claimUse, {
    tenantId: action.tenantId,
    approvalId,
    bindingHash: check.bindingHash,
    maxUses,
  });
  if (!claimed.ok || typeof claimed.value !== 'boolean') {
    return refuse('use_unavailable');
  }
  if (!claimed.value) return refuse('already_used');
  const afterMs = readClock(deps.clock);
  if (afterMs === undefined) return refuse('approval_misconfigured');
  if (!(afterMs < Date.parse(check.binding.expiresAt))) return refuse('expired');
  return check;
}

export interface MissionApprovalDeps extends ApprovalEvaluatorDeps {
  /** The same lookup the mission check uses. */
  lookupMissionAuthority: MissionAuthorityDeps['lookupMissionAuthority'];
  /** Version in force now: approvals lapse when policy moves on, as grants do. */
  lookupPolicyVersion: GovernanceLookup<{ tenantId: string }>;
  /** Distinct approvers a mission authority needs. No default. */
  requiredApprovers: number;
}

/**
 * Is a mission authority approved, exactly as it stands (AIO-172)? Reads only.
 * The sponsor may not be the approver: their consent is what created the
 * authority, so an approval that only repeats it would add nothing.
 */
export async function evaluateMissionApproval(
  key: Parameters<MissionAuthorityDeps['verifyApproval']>[0],
  deps: MissionApprovalDeps,
): Promise<ApprovalCheck> {
  const { tenantId, missionId, authorityId, approvalId } = key;
  if (!Number.isSafeInteger(deps.requiredApprovers) || deps.requiredApprovers < 1) {
    return refuse('approval_misconfigured');
  }
  const found = await safeLookup(deps.lookupMissionAuthority, {
    tenantId,
    authorityId,
  });
  if (!found.ok) return refuse('approval_unavailable');
  let authority: MissionAuthority;
  let authorityHash: string;
  try {
    authority = MissionAuthority.parse(found.value);
    authorityHash = hashMissionAuthority(authority);
  } catch {
    return refuse('malformed_approval');
  }
  if (authority.delegation.tenantId !== tenantId) return refuse('tenant_mismatch');
  if (
    authority.delegation.authorityId !== authorityId ||
    authority.missionId !== missionId ||
    authority.approval.approvalId !== approvalId
  ) {
    return refuse('scope_mismatch');
  }
  const policy = await safeLookup(deps.lookupPolicyVersion, { tenantId });
  if (!policy.ok || typeof policy.value !== 'string') {
    return refuse('approval_unavailable');
  }
  return checkApproval(
    {
      approvalId,
      tenantId,
      missionId,
      environment: authority.environment,
      policyVersion: policy.value,
      requiredApprovers: deps.requiredApprovers,
      selfRefs: [authority.sponsorRef, authority.delegation.subject.ref],
      subjectProblem: (subject) => {
        if (
          subject.kind !== 'mission_authority' ||
          subject.authorityId !== authorityId
        ) {
          return 'scope_mismatch';
        }
        return subject.authorityHash === authorityHash
          ? undefined
          : 'subject_altered';
      },
    },
    // A mission approval is never a self-approval, whatever policy says.
    { ...deps, selfApprovalPermitted: false },
  );
}

/** The verifier {@link MissionAuthorityDeps.verifyApproval} asks for. */
export function createMissionApprovalVerifier(
  deps: MissionApprovalDeps,
): MissionAuthorityDeps['verifyApproval'] {
  return async (key) => (await evaluateMissionApproval(key, deps)).allowed;
}
