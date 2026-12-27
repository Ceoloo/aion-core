import {
  IdentityCheckRequest,
  IdentityRecord,
  type IdentityCheck,
  type IdentityReasonCode,
} from '../contracts/identity-registry.js';
import type { Clock } from '../observability/clock.js';
import {
  isPositiveDuration,
  readClock,
  safeLookup,
  withinWindow,
  type GovernanceLookup,
} from './governance-support.js';

export interface IdentityRegistryDeps {
  clock: Clock;
  /** Reads one record by ref; null / undefined means not registered. */
  lookupIdentity: GovernanceLookup<{ tenantId: string; identityRef: string }>;
  /** How long a `lastVerifiedAt` stays good. */
  maxVerificationAgeMs: number;
}

const REASON_TEXT: Record<IdentityReasonCode, string> = {
  missing_identity: 'no authenticated identity was supplied',
  malformed_request: 'the identity request is malformed',
  registry_misconfigured: 'the clock or verification age is unusable',
  registry_unavailable: 'the identity registry could not be read',
  unknown_identity: 'the identity is not registered',
  malformed_identity: 'the identity record is malformed or not the one requested',
  tenant_mismatch: 'the identity belongs to another tenant',
  identity_revoked: 'the identity is revoked',
  identity_suspended: 'the identity is suspended',
  identity_inactive: 'the identity is pending or retired',
  environment_mismatch: 'the identity is not registered for this environment',
  stale_identity: 'the identity record is expired or needs re-verification',
  orphaned_identity: 'the identity has no usable human sponsor in its tenant',
};

function deny(reasonCode: IdentityReasonCode): IdentityCheck & { allowed: false } {
  return { allowed: false, reasonCode, reason: REASON_TEXT[reasonCode] };
}

async function loadRecord(
  deps: IdentityRegistryDeps,
  tenantId: string,
  identityRef: string,
): Promise<{ record: IdentityRecord } | { reasonCode: IdentityReasonCode }> {
  const found = await safeLookup(deps.lookupIdentity, { tenantId, identityRef });
  if (!found.ok) return { reasonCode: 'registry_unavailable' };
  if (found.value == null) return { reasonCode: 'unknown_identity' };
  try {
    const parsed = IdentityRecord.safeParse(found.value);
    if (parsed.success && parsed.data.identityRef === identityRef) {
      return { record: parsed.data };
    }
  } catch {
    // Unreadable record: denied as malformed below.
  }
  return { reasonCode: 'malformed_identity' };
}

/** Instant at which the record needs re-verification or expires. */
function goodUntilMs(record: IdentityRecord, maxAgeMs: number): number {
  return Math.min(
    Date.parse(record.expiresAt),
    Date.parse(record.lastVerifiedAt) + maxAgeMs,
  );
}

/** Standing checks that apply equally to an identity and to its sponsor. */
function standingProblem(
  record: IdentityRecord,
  tenantId: string,
  nowMs: number,
  maxAgeMs: number,
): IdentityReasonCode | undefined {
  if (record.tenantId !== tenantId) return 'tenant_mismatch';
  if (record.revocationState === 'revoked') return 'identity_revoked';
  if (record.revocationState === 'suspended') return 'identity_suspended';
  if (record.lifecycle !== 'active') return 'identity_inactive';
  if (
    !withinWindow(record.registeredAt, record.expiresAt, nowMs) ||
    !withinWindow(record.lastVerifiedAt, record.expiresAt, nowMs) ||
    !(nowMs < goodUntilMs(record, maxAgeMs))
  ) {
    return 'stale_identity';
  }
  return undefined;
}

/**
 * Is this authenticated identity in good standing here and now (AIO-167)?
 *
 * The sponsor must itself be a registered human in good standing in the same
 * tenant. That is one hop: a sponsor's own sponsor is not walked.
 */
export async function evaluateIdentity(
  input: unknown,
  deps: IdentityRegistryDeps,
): Promise<IdentityCheck> {
  let request: IdentityCheckRequest;
  try {
    const parsed = IdentityCheckRequest.safeParse(input);
    if (!parsed.success) {
      const ref =
        typeof input === 'object' && input !== null
          ? (input as { authenticatedRef?: unknown }).authenticatedRef
          : undefined;
      return deny(ref == null || ref === '' ? 'missing_identity' : 'malformed_request');
    }
    request = parsed.data;
  } catch {
    return deny('malformed_request');
  }
  if (!isPositiveDuration(deps.maxVerificationAgeMs)) {
    return deny('registry_misconfigured');
  }

  const { tenantId, authenticatedRef, environment } = request;
  const loaded = await loadRecord(deps, tenantId, authenticatedRef);
  if ('reasonCode' in loaded) return deny(loaded.reasonCode);
  const identity = loaded.record;

  const selfSponsored =
    identity.kind === 'human' && identity.sponsorRef === identity.identityRef;
  let sponsor: IdentityRecord | undefined;
  let sponsorUnavailable = false;
  if (selfSponsored) {
    sponsor = identity;
  } else if (identity.sponsorRef) {
    const found = await loadRecord(deps, tenantId, identity.sponsorRef);
    if ('record' in found) sponsor = found.record;
    else sponsorUnavailable = found.reasonCode === 'registry_unavailable';
  }

  // Read the clock after both lookups, so time spent waiting counts.
  const nowMs = readClock(deps.clock);
  if (nowMs === undefined) return deny('registry_misconfigured');
  const maxAge = deps.maxVerificationAgeMs;

  const problem = standingProblem(identity, tenantId, nowMs, maxAge);
  if (problem) return deny(problem);
  if (!identity.environments.includes(environment)) {
    return deny('environment_mismatch');
  }
  if (sponsorUnavailable) return deny('registry_unavailable');
  if (
    sponsor?.kind !== 'human' ||
    standingProblem(sponsor, tenantId, nowMs, maxAge) !== undefined
  ) {
    return deny('orphaned_identity');
  }

  return {
    allowed: true,
    identity,
    actor: {
      actorKind: identity.kind,
      actorRef: identity.identityRef,
      tenantId,
      environment,
      verifiedAt: identity.lastVerifiedAt,
      expiresAt: new Date(
        Math.min(goodUntilMs(identity, maxAge), goodUntilMs(sponsor, maxAge)),
      ).toISOString(),
    },
  };
}
