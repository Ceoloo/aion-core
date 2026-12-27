import { z } from 'zod';
import { RegistryEnvironment } from './agent-registry.js';
import { AuthorizationDecision } from './agent-security-evidence.js';
import { ApprovalStatus } from './approval.js';
import { canonicalHash } from './canonical-json.js';
import { Capability } from './capability.js';
import { GovernedActionId, Sha256Hex } from './governed-action.js';
import {
  ApprovalId,
  CorrelationId,
  ExecutionId,
  MissionId,
  OutcomeId,
} from './identifiers.js';
import {
  GovernedResourceRef,
  IdentityKind,
  KernelDecisionId,
} from './policy-kernel.js';

/**
 * Evidence Ledger Schema V1 (AIO-171, RFC-SEC-007 — PROPOSED, not wired in).
 *
 * {@link AgentSecurityEvidence} stays the finished proof pack for one
 * execution. A ledger record is one smaller fact, written as each stage
 * happens, so that a stage that never happened is visible as a gap. The result
 * record points at the pack by id instead of copying it.
 *
 * AION Data owns storage. A hash here shows that a record CHANGED only to
 * someone who kept the earlier hash somewhere the writer cannot reach. Hash
 * chaining alone is not immutability: whoever can rewrite the table can rewrite
 * the chain. See docs/sentinel-action-contracts.md for what Data must add.
 */

/** Branded ledger record id (`evl_…`; `evr_…` is an EvaluationId). */
export const EvidenceRecordId = z
  .string()
  .min(5)
  .max(128)
  .refine((value) => value.startsWith('evl_'), {
    message: 'EvidenceRecordId must start with "evl_"',
  })
  .brand('EvidenceRecordId');
export type EvidenceRecordId = z.infer<typeof EvidenceRecordId>;

/** Names only. How long each is kept is undecided and belongs to policy. */
export const EVIDENCE_RETENTION_CLASSES = [
  'standard',
  'extended',
  'legal_hold',
] as const;
export const EvidenceRetentionClass = z.enum(EVIDENCE_RETENTION_CLASSES);
export type EvidenceRetentionClass = z.infer<typeof EvidenceRetentionClass>;

/** A pointer: no spaces, bounded length. Prose does not fit in one. */
export const EvidenceRef = GovernedResourceRef.and(z.string().max(256));
/** A machine code such as `policy_denied`, never a message. */
export const EvidenceCode = z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/);

export const EVIDENCE_STAGES = [
  'intent',
  'decision',
  'approval',
  'execution',
  'result',
] as const;
export const EvidenceStage = z.enum(EVIDENCE_STAGES);
export type EvidenceStage = z.infer<typeof EvidenceStage>;

/** What each stage states. Hashes, ids and codes only: no free text. */
export const EvidenceFact = z.discriminatedUnion('stage', [
  z
    .object({
      stage: z.literal('intent'),
      capability: Capability,
      resourceRef: EvidenceRef,
      payloadHash: Sha256Hex,
    })
    .strict(),
  z
    .object({
      stage: z.literal('decision'),
      policyDecisionId: KernelDecisionId,
      decision: AuthorizationDecision,
      reasonCode: EvidenceCode,
    })
    .strict(),
  z
    .object({
      stage: z.literal('approval'),
      approvalId: ApprovalId,
      /** `hashApprovalBinding` of the approved terms. */
      bindingHash: Sha256Hex,
      status: ApprovalStatus,
      approverRefs: z.array(EvidenceRef),
    })
    .strict(),
  z
    .object({
      stage: z.literal('execution'),
      /** Existing `executionTraceRef`: where the audit events are. */
      executionTraceRef: EvidenceRef,
    })
    .strict(),
  z
    .object({
      stage: z.literal('result'),
      status: EvidenceCode,
      outcomeId: OutcomeId.nullable(),
      errorCode: EvidenceCode.nullable(),
      /** Existing `hashExternalResult` value. */
      resultHash: Sha256Hex.nullable(),
      /** `AgentSecurityEvidence.evidenceId`, once the pack exists. */
      securityEvidenceRef: EvidenceRef.nullable(),
    })
    .strict(),
]);
export type EvidenceFact = z.infer<typeof EvidenceFact>;

export const EvidenceLedgerRecord = z
  .object({
    schemaVersion: z.literal('1'),
    recordId: EvidenceRecordId,
    tenantId: EvidenceRef,
    missionId: MissionId,
    actionId: GovernedActionId,
    /** Null until an execution exists; mandatory once one does. */
    executionId: ExecutionId.nullable(),
    /** The RFC's trace id is the CorrelationId Core already propagates. */
    traceId: CorrelationId,
    environment: RegistryEnvironment,
    actorKind: IdentityKind,
    actorRef: EvidenceRef,
    policyVersion: EvidenceRef,
    /** `hashGovernedAction`: the same value in every record of one action. */
    actionHash: Sha256Hex,
    retentionClass: EvidenceRetentionClass,
    recordedAt: z.string().datetime(),
    fact: EvidenceFact,
  })
  .strict()
  .refine((r) => r.fact.stage !== 'execution' || r.executionId !== null, {
    message: 'an execution record needs an executionId',
  });
export type EvidenceLedgerRecord = z.infer<typeof EvidenceLedgerRecord>;

export const EVIDENCE_RECORD_DOMAIN = 'aion.evidence-record.v1';

/** For Data's signed checkpoints and for comparing two copies of a record. */
export function hashEvidenceRecord(record: EvidenceLedgerRecord): string {
  return canonicalHash(
    EvidenceLedgerRecord.parse(record),
    EVIDENCE_RECORD_DOMAIN,
  );
}

/** One execution attempt of one action. */
export const EvidenceTrailKey = z
  .object({
    tenantId: EvidenceRef,
    missionId: MissionId,
    actionId: GovernedActionId,
    /** Null when the action never reached execution. */
    executionId: ExecutionId.nullable(),
    traceId: CorrelationId,
  })
  .strict();
export type EvidenceTrailKey = z.infer<typeof EvidenceTrailKey>;

export const EVIDENCE_FINDING_CODES = [
  'malformed_key',
  'malformed_record',
  'tenant_mismatch',
  'duplicate_record_id',
  'duplicate_stage',
  'correlation_mismatch',
  'action_altered',
  'missing_intent',
  'missing_decision',
  'missing_approval',
  'missing_execution',
  'missing_result',
  'executed_without_authorization',
  'out_of_order',
] as const;
export const EvidenceFindingCode = z.enum(EVIDENCE_FINDING_CODES);
export type EvidenceFindingCode = z.infer<typeof EvidenceFindingCode>;

/** `index` is the position in the input; record contents are never repeated. */
export interface EvidenceFinding {
  code: EvidenceFindingCode;
  index: number | null;
}

export interface EvidenceTrailCheck {
  /** True only when there are no findings. */
  complete: boolean;
  findings: EvidenceFinding[];
}
