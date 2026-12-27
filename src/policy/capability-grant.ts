import {
  CapabilityGrant,
  CapabilityGrantRequest,
  CapabilityGrantRevocation,
  CapabilityGrantRevocationId,
  RevokeCapabilityGrantRequest,
  type CapabilityGrantDecision,
  type CapabilityGrantReasonCode,
  type CapabilityGrantRevocationResult,
  type RevocationReasonCode,
} from '../contracts/capability-grant.js';
import type { KernelDecision } from '../contracts/policy-kernel.js';
import type { Clock } from '../observability/clock.js';
import {
  readClock,
  safeLookup,
  withinWindow,
  type GovernanceLookup,
} from './governance-support.js';
import {
  decisionForObligations,
  evaluatePolicyKernel,
  mergeKernelObligations,
  type PolicyKernelDeps,
} from './policy-kernel.js';

type GrantKey = { tenantId: string; grantId: string };

export interface CapabilityGrantDeps {
  /** The kernel is always consulted; its clock is used throughout. */
  kernel: PolicyKernelDeps;
  lookupGrant: GovernanceLookup<GrantKey>;
  /** `null` = confirmed not revoked. Anything else, even undefined, denies. */
  lookupRevocation: GovernanceLookup<GrantKey>;
  /**
   * `null` = confirmed unused by this execution. Anything else denies. This is
   * a read: the enforcement point must still claim the use atomically.
   */
  lookupUse: GovernanceLookup<GrantKey & { executionId: string }>;
}

const REASON_TEXT: Record<CapabilityGrantReasonCode, string> = {
  granted: 'policy allows the request and the grant covers it',
  obligation_required: 'permitted only once every listed obligation is met',
  malformed_request: 'the grant request is malformed',
  clock_unavailable: 'the clock is unusable',
  policy_denied: 'policy denies the request; a grant cannot override it',
  grant_unavailable: 'the grant could not be read',
  unknown_grant: 'the grant does not exist',
  malformed_grant: 'the grant is malformed or not the one requested',
  tenant_mismatch: 'the grant belongs to another tenant',
  scope_mismatch: 'the grant does not cover this exact request',
  stale_grant: 'the grant is expired, not yet valid or from an older policy',
  grant_revoked: 'the grant is revoked',
  revocation_unavailable: 'revocation state could not be confirmed',
  duplicate_execution: 'this execution has already used the grant',
  use_unavailable: 'prior use could not be confirmed',
};

type Found<T> = { value: T } | { problem: 'unavailable' | 'unknown' | 'malformed' };

async function loadGrant(
  lookup: GovernanceLookup<GrantKey>,
  key: GrantKey,
): Promise<Found<CapabilityGrant>> {
  const found = await safeLookup(lookup, key);
  if (!found.ok) return { problem: 'unavailable' };
  if (found.value == null) return { problem: 'unknown' };
  try {
    const parsed = CapabilityGrant.safeParse(found.value);
    if (parsed.success && parsed.data.grantId === key.grantId) {
      return { value: parsed.data };
    }
  } catch {
    // Unreadable record: denied as malformed below.
  }
  return { problem: 'malformed' };
}

/**
 * May this execution use this grant for this request (AIO-170)?
 *
 * The kernel runs first and its DENY is final, so a grant can add obligations
 * but can never loosen policy. Revocation is read last, closest to use.
 */
export async function evaluateCapabilityGrant(
  input: unknown,
  deps: CapabilityGrantDeps,
): Promise<CapabilityGrantDecision> {
  let parsed: CapabilityGrantRequest | undefined;
  try {
    const result = CapabilityGrantRequest.safeParse(input);
    if (result.success) parsed = result.data;
  } catch {
    // Unreadable input: denied as malformed below.
  }
  let kernel: KernelDecision | undefined;
  const deny = (
    reasonCode: CapabilityGrantReasonCode,
  ): CapabilityGrantDecision => ({
    decision: 'DENY',
    reasonCode,
    reason: REASON_TEXT[reasonCode],
    obligations: [],
    grantId: parsed?.grantId ?? null,
    executionId: parsed?.executionId ?? null,
    kernelDecisionId: kernel?.decisionId ?? null,
    expiresAt: null,
  });
  if (!parsed) return deny('malformed_request');
  const { request, grantId, executionId } = parsed;

  kernel = await evaluatePolicyKernel(request, deps.kernel);
  if (kernel.decision === 'DENY') return deny('policy_denied');

  const key = { tenantId: request.tenantId, grantId };
  const loaded = await loadGrant(deps.lookupGrant, key);
  if ('problem' in loaded) {
    return deny(
      loaded.problem === 'unavailable'
        ? 'grant_unavailable'
        : loaded.problem === 'unknown'
          ? 'unknown_grant'
          : 'malformed_grant',
    );
  }
  const grant = loaded.value;
  if (grant.tenantId !== request.tenantId) return deny('tenant_mismatch');
  if (
    grant.actorKind !== request.actor.actorKind ||
    grant.actorRef !== request.actor.actorRef ||
    grant.missionId !== request.missionId ||
    grant.capability !== request.capability ||
    grant.resourceRef !== request.resource.resourceRef ||
    grant.environment !== request.environment
  ) {
    return deny('scope_mismatch');
  }

  const use = await safeLookup(deps.lookupUse, { ...key, executionId });
  if (!use.ok || use.value === undefined) return deny('use_unavailable');
  if (use.value !== null) return deny('duplicate_execution');

  const revocation = await safeLookup(deps.lookupRevocation, key);
  if (!revocation.ok || revocation.value === undefined) {
    return deny('revocation_unavailable');
  }
  if (revocation.value !== null) return deny('grant_revoked');

  // Read the clock after every lookup, so time spent waiting counts.
  const nowMs = readClock(deps.kernel.clock);
  if (nowMs === undefined) return deny('clock_unavailable');
  if (
    grant.policyVersion !== request.policyVersion ||
    !withinWindow(grant.issuedAt, grant.expiresAt, nowMs)
  ) {
    return deny('stale_grant');
  }
  if (!withinWindow(kernel.evaluatedAt, kernel.expiresAt, nowMs)) {
    return deny('policy_denied');
  }

  const obligations = mergeKernelObligations(
    kernel.obligations,
    grant.obligations,
  );
  const reasonCode = obligations.length > 0 ? 'obligation_required' : 'granted';
  return {
    decision: decisionForObligations(obligations),
    reasonCode,
    reason: REASON_TEXT[reasonCode],
    obligations,
    grantId,
    executionId,
    kernelDecisionId: kernel.decisionId,
    expiresAt: new Date(
      Math.min(Date.parse(grant.expiresAt), Date.parse(kernel.expiresAt)),
    ).toISOString(),
  };
}

export interface RevokeCapabilityGrantDeps {
  clock: Clock;
  /** Mints `cgrv_…` ids. */
  newRevocationId: () => string;
  lookupGrant: GovernanceLookup<GrantKey>;
  /** `null` = confirmed not revoked yet. */
  lookupRevocation: GovernanceLookup<GrantKey>;
}

const REVOCATION_TEXT: Record<RevocationReasonCode, string> = {
  malformed_request: 'the revocation request is malformed',
  revocation_misconfigured: 'the clock or id source is unusable',
  grant_unavailable: 'the grant could not be read',
  unknown_grant: 'the grant does not exist',
  malformed_grant: 'the grant is malformed or not the one requested',
  tenant_mismatch: 'the revoker and the grant are not in the same tenant',
  stale_identity: 'the revoker verification is expired or not yet valid',
  revocation_unavailable: 'existing revocation state could not be read',
  malformed_revocation: 'an existing revocation receipt is unreadable',
};

/**
 * Produce the receipt that revokes a grant (AIO-170). Idempotent: once a
 * receipt exists it is returned unchanged with `replayed: true`. An expired
 * grant can still be revoked.
 *
 * Pure: the caller stores the receipt, unique per tenant and grant, and decides
 * WHO may revoke. That policy is not settled by RFC-SEC-006.
 */
export async function revokeCapabilityGrant(
  input: unknown,
  deps: RevokeCapabilityGrantDeps,
): Promise<CapabilityGrantRevocationResult> {
  const refuse = (
    reasonCode: RevocationReasonCode,
  ): CapabilityGrantRevocationResult => ({
    allowed: false,
    reasonCode,
    reason: REVOCATION_TEXT[reasonCode],
  });

  let request: RevokeCapabilityGrantRequest;
  try {
    const parsed = RevokeCapabilityGrantRequest.safeParse(input);
    if (!parsed.success) return refuse('malformed_request');
    request = parsed.data;
  } catch {
    return refuse('malformed_request');
  }
  const { grantId, tenantId, revokedBy, reason } = request;
  if (revokedBy.tenantId !== tenantId) return refuse('tenant_mismatch');

  const key = { tenantId, grantId };
  const loaded = await loadGrant(deps.lookupGrant, key);
  if ('problem' in loaded) {
    return refuse(
      loaded.problem === 'unavailable'
        ? 'grant_unavailable'
        : loaded.problem === 'unknown'
          ? 'unknown_grant'
          : 'malformed_grant',
    );
  }
  if (loaded.value.tenantId !== tenantId) return refuse('tenant_mismatch');

  const existing = await safeLookup(deps.lookupRevocation, key);
  if (!existing.ok || existing.value === undefined) {
    return refuse('revocation_unavailable');
  }

  const nowMs = readClock(deps.clock);
  if (nowMs === undefined) return refuse('revocation_misconfigured');
  if (!withinWindow(revokedBy.verifiedAt, revokedBy.expiresAt, nowMs)) {
    return refuse('stale_identity');
  }

  if (existing.value !== null) {
    try {
      const receipt = CapabilityGrantRevocation.safeParse(existing.value);
      if (
        receipt.success &&
        receipt.data.grantId === grantId &&
        receipt.data.tenantId === tenantId
      ) {
        return { allowed: true, receipt: receipt.data, replayed: true };
      }
    } catch {
      // Unreadable receipt: refused below. The grant itself still denies.
    }
    return refuse('malformed_revocation');
  }

  try {
    return {
      allowed: true,
      replayed: false,
      receipt: {
        revocationId: CapabilityGrantRevocationId.parse(deps.newRevocationId()),
        grantId,
        tenantId,
        revokedByKind: revokedBy.actorKind,
        revokedByRef: revokedBy.actorRef,
        reason,
        revokedAt: new Date(nowMs).toISOString(),
      },
    };
  } catch {
    return refuse('revocation_misconfigured');
  }
}
