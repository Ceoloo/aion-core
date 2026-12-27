import {
  CapabilityGrantRequest,
  ManualClock,
  evaluateCapabilityGrant,
  revokeCapabilityGrant,
  type CapabilityGrantRevocation,
} from '../../src/index.js';
import { AGENT, EARLIER, NOW, bundle, kernelDeps, rawRequest } from './sentinel-fixtures.js';

/**
 * What an enforcement point needs around `evaluateCapabilityGrant`, in memory
 * and for tests only. The evaluator reads; it cannot hold anything still. The
 * store has to do the last check and the claim as ONE step.
 */
export const EXPIRES = '2026-06-01T12:00:30.000Z';
export const rawGrant = (overrides: Record<string, unknown> = {}) => ({
  grantId: 'cgr_1',
  actorKind: 'agent',
  actorRef: AGENT,
  tenantId: 'tenant-a',
  missionId: 'msn_1',
  missionAuthorityId: 'auth_root',
  capability: 'crm.write',
  resourceRef: 'crm/contact/1',
  environment: 'staging',
  policyVersion: 'v1',
  obligations: [],
  issuedAt: EARLIER,
  expiresAt: EXPIRES,
  ...overrides,
});
export const useBy = (executionId = 'exe_1') => ({ request: rawRequest, grantId: 'cgr_1', executionId });

export type ClaimOutcome = 'claimed' | 'revoked' | 'already_used' | 'expired' | 'policy_changed';
export interface Claim {
  grantId: string;
  executionId: string;
  policyVersion: string;
  /** From the decision: the earlier of grant and policy expiry. */
  expiresAt: string;
}

/** Safe: every check and the write happen with nothing able to run between. */
export class AtomicGrantStore {
  grant: unknown = rawGrant();
  policy = bundle();
  readonly receipts = new Map<string, CapabilityGrantRevocation>();
  readonly uses = new Set<string>();
  /** Commit order, so a test can see a use recorded after a revocation. */
  readonly journal: string[] = [];

  constructor(readonly clock: ManualClock = new ManualClock(NOW)) {}

  protected refusal(claim: Claim): Exclude<ClaimOutcome, 'claimed'> | undefined {
    if (this.receipts.has(claim.grantId)) return 'revoked';
    if (this.uses.has(claim.executionId)) return 'already_used';
    if (this.policy.version !== claim.policyVersion) return 'policy_changed';
    if (this.clock.now().getTime() >= Date.parse(claim.expiresAt)) return 'expired';
    return undefined;
  }

  protected record(claim: Claim): 'claimed' {
    this.uses.add(claim.executionId);
    this.journal.push(`used:${claim.executionId}`);
    return 'claimed';
  }

  async claim(claim: Claim): Promise<ClaimOutcome> {
    return this.refusal(claim) ?? this.record(claim);
  }

  /** Unique per grant: the first receipt wins and is what every caller gets. */
  async saveReceipt(receipt: CapabilityGrantRevocation): Promise<CapabilityGrantRevocation> {
    const first = this.receipts.get(receipt.grantId);
    if (first) return first;
    this.receipts.set(receipt.grantId, receipt);
    this.journal.push('revoked');
    return receipt;
  }
}

/** UNSAFE on purpose: same checks, but the write is a separate step. */
export class CheckThenWriteStore extends AtomicGrantStore {
  override async claim(claim: Claim): Promise<ClaimOutcome> {
    const refused = this.refusal(claim);
    await Promise.resolve(); // Where a real store makes its second round trip.
    return refused ?? this.record(claim);
  }
}

/** UNSAFE on purpose: a unique key on the use, and nothing else. */
export class UniqueUseOnlyStore extends AtomicGrantStore {
  override async claim(claim: Claim): Promise<ClaimOutcome> {
    return this.uses.has(claim.executionId) ? 'already_used' : this.record(claim);
  }
}

/** Check, claim, then act. `beforeClaim` is the gap a race has to land in. */
export async function dispatch(
  input: unknown,
  store: AtomicGrantStore,
  effect: () => void,
  beforeClaim: () => Promise<void> | void = () => undefined,
): Promise<string> {
  const decision = await evaluateCapabilityGrant(input, {
    kernel: kernelDeps(undefined, { clock: store.clock, lookupPolicy: () => store.policy }),
    lookupGrant: () => store.grant,
    lookupRevocation: ({ grantId }) => store.receipts.get(grantId) ?? null,
    lookupUse: ({ executionId }) => (store.uses.has(executionId) ? { executionId } : null),
  });
  if (decision.decision !== 'ALLOW') return decision.reasonCode;
  await beforeClaim();
  const { request, grantId, executionId } = CapabilityGrantRequest.parse(input);
  const outcome = await store.claim({
    grantId,
    executionId,
    policyVersion: request.policyVersion,
    expiresAt: decision.expiresAt!,
  });
  if (outcome === 'claimed') effect();
  return outcome;
}

let minted = 0;
/** Produce the receipt and store it; returns the receipt that stands. */
export async function revoke(store: AtomicGrantStore, reason = 'contain') {
  const result = await revokeCapabilityGrant(
    { grantId: 'cgr_1', tenantId: 'tenant-a', revokedBy: rawRequest.actor, reason },
    {
      clock: store.clock,
      newRevocationId: () => `cgrv_${++minted}`,
      lookupGrant: () => store.grant,
      lookupRevocation: ({ grantId }) => store.receipts.get(grantId) ?? null,
    },
  );
  if (!result.allowed) throw new Error(result.reasonCode);
  return store.saveReceipt(result.receipt);
}
