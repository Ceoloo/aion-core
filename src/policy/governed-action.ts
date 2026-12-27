import { canonicalJson } from '../contracts/canonical-json.js';
import {
  EnvelopeKeyRecord,
  GovernedAction,
  GovernedActionEnvelope,
  UnsignedGovernedActionEnvelope,
  VerifyGovernedActionRequest,
  governedActionSigningBytes,
  hashActionPayload,
  hashGovernedAction,
  type EnvelopeReasonCode,
  type GovernedActionCheck,
  type IssueEnvelopeCheck,
} from '../contracts/governed-action.js';
import type { Clock } from '../observability/clock.js';
import type {
  EnvelopeNonceStore,
  EnvelopeSigner,
  EnvelopeVerifier,
} from '../ports/envelope-crypto.js';
import {
  isPositiveDuration,
  readClock,
  requestProblem,
  safeLookup,
} from './governance-support.js';

export interface IssueEnvelopeDeps {
  clock: Clock;
  signer: EnvelopeSigner;
  /** At least 128 random bits, base64url. */
  newNonce: () => string;
  lifetimeMs: number;
}

/**
 * Sign an action that has ALREADY been authorized (AIO-169). This decides
 * nothing: the caller runs the identity, mission, grant, policy and approval
 * checks first.
 */
export async function issueGovernedActionEnvelope(
  input: { action: GovernedAction; audience: string },
  deps: IssueEnvelopeDeps,
): Promise<IssueEnvelopeCheck> {
  const nowMs = readClock(deps.clock);
  if (nowMs === undefined || !isPositiveDuration(deps.lifetimeMs)) {
    return {
      allowed: false,
      reasonCode: 'envelope_misconfigured',
      reason: 'the clock or envelope lifetime is unusable',
    };
  }
  let unsigned: UnsignedGovernedActionEnvelope;
  try {
    unsigned = UnsignedGovernedActionEnvelope.parse({
      ...GovernedAction.parse(input.action),
      envelopeVersion: '1',
      audience: input.audience,
      nonce: deps.newNonce(),
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + deps.lifetimeMs).toISOString(),
      keyId: deps.signer.keyId,
    });
  } catch {
    return {
      allowed: false,
      reasonCode: 'malformed_envelope',
      reason: 'the action, audience, nonce or key id is malformed',
    };
  }
  try {
    const signature = await deps.signer.sign(governedActionSigningBytes(unsigned));
    return {
      allowed: true,
      envelope: GovernedActionEnvelope.parse({ ...unsigned, signature }),
    };
  } catch {
    return {
      allowed: false,
      reasonCode: 'signing_failed',
      reason: 'the signer failed or returned an unusable signature',
    };
  }
}

export interface VerifyEnvelopeDeps {
  clock: Clock;
  /** This enforcement point's own name. */
  audience: string;
  verifier: EnvelopeVerifier;
  nonces: EnvelopeNonceStore;
  /** Refuse envelopes issued for longer than this, whoever signed them. */
  maxLifetimeMs: number;
}

const REASON_TEXT: Record<EnvelopeReasonCode, string> = {
  malformed_envelope: 'the envelope or verification request is malformed',
  envelope_misconfigured: 'the clock, audience or lifetime limit is unusable',
  key_unavailable: 'the signing key or signature could not be checked',
  unknown_key: 'the signing key is not known',
  key_not_valid: 'the signing key is revoked, retired or not for this scope',
  signature_invalid: 'the signature does not match the envelope',
  wrong_audience: 'the envelope is for another enforcement point',
  stale_identity: 'the actor verification is expired or not yet valid',
  tenant_mismatch: 'actor, resource and envelope are not in the same tenant',
  environment_mismatch: 'the envelope is for another environment',
  scope_mismatch: 'the envelope does not cover this exact request',
  stale_policy: 'the envelope was issued under another policy version',
  payload_mismatch: 'the payload is not the one that was signed',
  not_yet_valid: 'the envelope is not valid yet',
  expired: 'the envelope has expired',
  lifetime_exceeded: 'the envelope lifetime is invalid or too long',
  nonce_unavailable: 'nonce uniqueness could not be confirmed',
  replayed: 'the envelope has already been used',
};

const refuse = (reasonCode: EnvelopeReasonCode): GovernedActionCheck => ({
  allowed: false,
  reasonCode,
  reason: REASON_TEXT[reasonCode],
});

/**
 * May this exact payload be executed here, now, once (AIO-169)?
 *
 * The signature is checked before any field is trusted. The nonce is claimed
 * last, so a refused envelope never burns one, and the clock is read again
 * afterwards so a slow claim cannot outlive the envelope.
 */
export async function verifyGovernedAction(
  input: unknown,
  deps: VerifyEnvelopeDeps,
): Promise<GovernedActionCheck> {
  let parsed: VerifyGovernedActionRequest;
  let canonicalPayload: string;
  let payloadHash: string;
  let actionHash: string;
  let message: Uint8Array;
  try {
    parsed = VerifyGovernedActionRequest.parse(input);
    canonicalPayload = canonicalJson(parsed.payload);
    payloadHash = hashActionPayload(JSON.parse(canonicalPayload));
    actionHash = hashGovernedAction(parsed.envelope);
    message = governedActionSigningBytes(parsed.envelope);
  } catch {
    return refuse('malformed_envelope');
  }
  const { envelope, request, executionId } = parsed;
  const { keyId, signature } = envelope;

  const found = await safeLookup((k) => deps.verifier.lookupKey(k), { keyId });
  if (!found.ok) return refuse('key_unavailable');
  if (found.value == null) return refuse('unknown_key');
  const keyRecord = EnvelopeKeyRecord.safeParse(found.value);
  if (!keyRecord.success || keyRecord.data.keyId !== keyId) {
    return refuse('key_unavailable');
  }
  const key = keyRecord.data;

  const verified = await safeLookup((v) => deps.verifier.verify(v), {
    keyId,
    message,
    signature,
  });
  if (!verified.ok) return refuse('key_unavailable');
  if (verified.value !== true) return refuse('signature_invalid');

  const issuedMs = Date.parse(envelope.issuedAt);
  const expiresMs = Date.parse(envelope.expiresAt);
  if (
    key.revoked ||
    key.environment !== envelope.environment ||
    (key.tenants !== '*' && !key.tenants.includes(envelope.tenantId)) ||
    !(Date.parse(key.activeFrom) <= issuedMs) ||
    (key.retiredAt !== null && !(issuedMs < Date.parse(key.retiredAt)))
  ) {
    return refuse('key_not_valid');
  }

  const nowMs = readClock(deps.clock);
  if (
    nowMs === undefined ||
    !deps.audience ||
    !isPositiveDuration(deps.maxLifetimeMs)
  ) {
    return refuse('envelope_misconfigured');
  }
  if (envelope.audience !== deps.audience) return refuse('wrong_audience');
  const problem = requestProblem(request, nowMs);
  if (problem) return refuse(problem);
  if (envelope.tenantId !== request.tenantId) return refuse('tenant_mismatch');
  if (envelope.environment !== request.environment) {
    return refuse('environment_mismatch');
  }
  if (
    envelope.actorKind !== request.actor.actorKind ||
    envelope.actorRef !== request.actor.actorRef ||
    envelope.missionId !== request.missionId ||
    envelope.capability !== request.capability ||
    envelope.resourceRef !== request.resource.resourceRef ||
    envelope.executionId !== executionId
  ) {
    return refuse('scope_mismatch');
  }
  if (envelope.policyVersion !== request.policyVersion) {
    return refuse('stale_policy');
  }
  if (envelope.payloadHash !== payloadHash) return refuse('payload_mismatch');

  const lifetimeMs = expiresMs - issuedMs;
  if (!(lifetimeMs > 0 && lifetimeMs <= deps.maxLifetimeMs)) {
    return refuse('lifetime_exceeded');
  }
  if (!(issuedMs <= nowMs)) return refuse('not_yet_valid');
  if (!(nowMs < expiresMs)) return refuse('expired');

  const claimed = await safeLookup((c) => deps.nonces.claim(c), {
    tenantId: envelope.tenantId,
    audience: envelope.audience,
    nonce: envelope.nonce,
    expiresAt: envelope.expiresAt,
  });
  if (!claimed.ok || typeof claimed.value !== 'boolean') {
    return refuse('nonce_unavailable');
  }
  if (!claimed.value) return refuse('replayed');
  const afterMs = readClock(deps.clock);
  if (afterMs === undefined) return refuse('envelope_misconfigured');
  if (!(afterMs < expiresMs)) return refuse('expired');
  if (!(afterMs < Date.parse(request.actor.expiresAt))) {
    return refuse('stale_identity');
  }

  return {
    allowed: true,
    envelope,
    actionHash,
    payload: JSON.parse(canonicalPayload) as unknown,
  };
}
