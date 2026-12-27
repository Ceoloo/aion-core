import { z } from 'zod';
import type { ActorType, AgentActor } from './actor.js';
import { RegistryEnvironment, RevocationState } from './agent-registry.js';
import type { PrincipalKind } from './authority.js';
import {
  GovernedResourceRef,
  IdentityKind,
  type GovernanceCheck,
  type VerifiedActor,
} from './policy-kernel.js';

/**
 * Identity Registry contract (AIO-167, RFC-SEC-003 — PROPOSED, not wired in).
 *
 * Generalizes the Agent Identity Registry to human, service, device and tool
 * identities. For agents, `AgentActor` / `AgentRegistryRecord` stay canonical
 * and {@link identityRecordFromAgentActor} projects onto this shape.
 *
 * A record says an identity is in good standing. It grants no capability, and
 * no trust follows from an identity's kind or role.
 */

/** Where existing actor types land. Devices and tools have no Actor today. */
export const IDENTITY_KIND_BY_ACTOR_TYPE = {
  human: 'human',
  agent: 'agent',
  service: 'service',
  system: 'service',
} as const satisfies Record<ActorType, IdentityKind>;

/**
 * Delegation principals each kind may appear as. Services and devices have no
 * PrincipalKind today, so they cannot hold delegated authority.
 */
export const PRINCIPAL_KINDS_BY_IDENTITY_KIND = {
  human: ['human', 'operator'],
  agent: ['orchestrator', 'sub-agent'],
  service: [],
  device: [],
  tool: ['tool'],
} as const satisfies Record<IdentityKind, readonly PrincipalKind[]>;

/**
 * Administrative lifecycle. Containment stays on the existing
 * {@link RevocationState}; both must be `active` for an identity to be usable.
 */
export const IDENTITY_LIFECYCLES = ['pending', 'active', 'retired'] as const;
export const IdentityLifecycle = z.enum(IDENTITY_LIFECYCLES);
export type IdentityLifecycle = z.infer<typeof IdentityLifecycle>;

/** Pointer to attestation evidence — never the credential itself. */
export const IdentityAttestation = z
  .object({
    method: z.string().min(1),
    evidenceRef: GovernedResourceRef,
    attestedAt: z.string().datetime(),
  })
  .strict();
export type IdentityAttestation = z.infer<typeof IdentityAttestation>;

export const IdentityRecord = z
  .object({
    /** Canonical handle: `agentUri` for agents that have one, else the id. */
    identityRef: z.string().min(1),
    kind: IdentityKind,
    /**
     * `identityRef` of the accountable human. Optional so that an orphan is
     * representable (and denied as one) rather than unreadable. Only a human
     * may name themselves, which is what ends the sponsor chain.
     */
    sponsorRef: z.string().min(1).optional(),
    tenantId: z.string().min(1),
    environments: z.array(RegistryEnvironment).min(1),
    lifecycle: IdentityLifecycle,
    revocationState: RevocationState,
    registeredAt: z.string().datetime(),
    /** Last time the registry re-confirmed this record. */
    lastVerifiedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    attestation: IdentityAttestation.optional(),
  })
  .strict();
export type IdentityRecord = z.infer<typeof IdentityRecord>;

export const IdentityCheckRequest = z
  .object({
    /**
     * The ref the enforcement point AUTHENTICATED, never one a caller claimed:
     * the registry confirms standing, it does not verify credentials.
     */
    authenticatedRef: z.string().min(1),
    tenantId: z.string().min(1),
    environment: RegistryEnvironment,
  })
  .strict();
export type IdentityCheckRequest = z.infer<typeof IdentityCheckRequest>;

export const IDENTITY_REASON_CODES = [
  'missing_identity',
  'malformed_request',
  'registry_misconfigured',
  'registry_unavailable',
  'unknown_identity',
  'malformed_identity',
  'tenant_mismatch',
  'identity_revoked',
  'identity_suspended',
  'identity_inactive',
  'environment_mismatch',
  'stale_identity',
  'orphaned_identity',
] as const;
export const IdentityReasonCode = z.enum(IDENTITY_REASON_CODES);
export type IdentityReasonCode = z.infer<typeof IdentityReasonCode>;

/** On success, the actor to place on a KernelRequest. */
export type IdentityCheck = GovernanceCheck<
  IdentityReasonCode,
  { actor: VerifiedActor; identity: IdentityRecord }
>;

/**
 * Project a registered agent onto an IdentityRecord. The caller supplies what
 * AgentActor does not hold; `owner` is free text ("human or team"), so it is
 * not accepted as a sponsor reference. Throws when tenant or environment is
 * missing, like `toAgentRegistryRecord`.
 */
export function identityRecordFromAgentActor(
  agent: AgentActor,
  input: Pick<
    IdentityRecord,
    'sponsorRef' | 'lifecycle' | 'registeredAt' | 'lastVerifiedAt' | 'expiresAt'
  > & { attestation?: IdentityAttestation },
): IdentityRecord {
  return IdentityRecord.parse({
    ...input,
    identityRef: agent.agentUri ?? agent.agentId,
    kind: 'agent',
    tenantId: agent.tenantId,
    environments: agent.environment ? [agent.environment] : [],
    revocationState: agent.revocationState,
  });
}
