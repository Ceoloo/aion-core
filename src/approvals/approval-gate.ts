import type { ApprovalStore } from '../ports/approval-store.js';
import type {
  ApprovalRequest,
  ApprovalDecision,
} from '../contracts/approval.js';
import type { Command } from '../contracts/command.js';
import type { PolicyDecision } from '../contracts/policy.js';
import type { RunId, ApprovalId } from '../contracts/identifiers.js';
import { newApprovalId } from '../contracts/identifiers.js';
import type { Clock } from '../observability/clock.js';
import { systemClock } from '../observability/clock.js';
import {
  NotFoundError,
  InvalidStateTransitionError,
  PermissionDeniedError,
} from '../errors/index.js';

/**
 * ApprovalGate.
 *
 * The human-gate abstraction (aion-docs/governance/human-gates.md). It creates
 * gate requests when policy demands one and records human decisions, enforcing
 * the invariants:
 *
 *  - **Fails safe** — a run only proceeds on an explicit `granted`.
 *  - **A worker never approves its own gate** — the approver's identity must
 *    differ from the run's worker identity.
 *  - **Carries enough context to decide** — the request stores the proposed
 *    command and its risk, so approval can resume the exact original run.
 *
 * Phase 1 has no UI/Slack/email; the gate proves the contract in-memory.
 */
export class ApprovalGate {
  constructor(
    private readonly store: ApprovalStore,
    private readonly clock: Clock = systemClock,
    /**
     * `defaultTtlMs`: lifetime of a request that names no expiry of its own. A
     * gate with one also refuses to grant or use a stored request without an
     * expiry, because nobody can say it is still in time.
     */
    private readonly options: { defaultTtlMs?: number } = {},
  ) {}

  /** Create a pending gate for a paused run. */
  async request(
    command: Command,
    runId: RunId,
    decision: PolicyDecision,
    binding: {
      executionId?: ApprovalRequest['executionId'];
      tenantId?: string;
      expiresAt?: string;
    } = {},
  ): Promise<ApprovalRequest> {
    const requestedAt = this.clock.now();
    const expiresAt =
      binding.expiresAt ??
      (this.options.defaultTtlMs !== undefined
        ? new Date(requestedAt.getTime() + this.options.defaultTtlMs).toISOString()
        : undefined);
    const request: ApprovalRequest = {
      approvalId: newApprovalId(),
      runId,
      requestId: command.requestId,
      ...(command.missionId ? { missionId: command.missionId } : {}),
      ...(binding.executionId ? { executionId: binding.executionId } : {}),
      ...(binding.tenantId ? { tenantId: binding.tenantId } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      command,
      riskLevel: decision.riskLevel,
      reason: decision.reason,
      status: 'pending',
      requestedAt: requestedAt.toISOString(),
    };
    await this.store.save(request);
    return request;
  }

  /**
   * Mark a granted approval as consumed, immediately before the work it covers
   * starts. Only one caller can succeed, and never after the expiry.
   * Replay of a consumed approvalId is DENY (Mission 003).
   */
  async consume(approvalId: ApprovalId): Promise<ApprovalRequest> {
    const existing = await this.store.get(approvalId);
    if (!existing) {
      throw new NotFoundError(
        `approval request "${approvalId}" not found`,
        { approvalId },
      );
    }
    if (existing.status !== 'granted') {
      throw new InvalidStateTransitionError(
        `approval "${approvalId}" must be granted before consume (is ${existing.status})`,
        { approvalId, status: existing.status },
      );
    }
    if (existing.consumedAt) {
      throw new InvalidStateTransitionError(
        `approval "${approvalId}" already consumed`,
        { approvalId, consumedAt: existing.consumedAt },
      );
    }
    this.assertNotExpired(existing);
    const updated: ApprovalRequest = {
      ...existing,
      consumedAt: this.clock.isoNow(),
    };
    if (!(await this.store.compareAndSave(updated, 'granted'))) {
      throw new InvalidStateTransitionError(
        `approval "${approvalId}" was already used`,
        { approvalId },
      );
    }
    return updated;
  }

  async get(id: ApprovalId): Promise<ApprovalRequest | undefined> {
    return this.store.get(id);
  }

  /**
   * Load the gate a decision is about, or throw if it cannot be decided: it is
   * unknown, already decided, the approver is the run's own worker, or it is
   * being granted after it expired. An expired gate can still be rejected.
   */
  async getDecidable(decision: ApprovalDecision): Promise<ApprovalRequest> {
    const existing = await this.store.get(decision.approvalId);
    if (!existing) {
      throw new NotFoundError(
        `approval request "${decision.approvalId}" not found`,
        { approvalId: decision.approvalId },
      );
    }
    if (existing.status !== 'pending') {
      throw new InvalidStateTransitionError(
        `approval "${decision.approvalId}" is already ${existing.status}`,
        { approvalId: decision.approvalId, status: existing.status },
      );
    }
    if (decision.decidedBy === existing.command.actor.actorId) {
      throw new PermissionDeniedError(
        'a worker cannot approve its own gate',
        {
          approvalId: decision.approvalId,
          decidedBy: decision.decidedBy,
        },
      );
    }

    if (decision.approve) this.assertNotExpired(existing);
    return existing;
  }

  /**
   * Record a human decision on a pending gate. Returns the updated request.
   * Throws as {@link getDecidable} does, and when another decision got there
   * first: of several concurrent decisions exactly one is recorded.
   */
  async decide(decision: ApprovalDecision): Promise<ApprovalRequest> {
    const existing = await this.getDecidable(decision);
    const updated: ApprovalRequest = {
      ...existing,
      status: decision.approve ? 'granted' : 'rejected',
      decidedAt: this.clock.isoNow(),
      decidedBy: decision.decidedBy,
      ...(decision.note ? { note: decision.note } : {}),
    };
    if (!(await this.store.compareAndSave(updated, 'pending'))) {
      throw new InvalidStateTransitionError(
        `approval "${decision.approvalId}" is already decided`,
        { approvalId: decision.approvalId },
      );
    }
    return updated;
  }

  /**
   * A request without an expiry (stored before expiries were set) counts as
   * expired when this gate sets a lifetime, and has no time limit otherwise. An
   * expiry that cannot be read counts as passed: it fails safe.
   */
  private assertNotExpired(request: ApprovalRequest): void {
    if (request.expiresAt === undefined && this.options.defaultTtlMs === undefined) return;
    if (Date.parse(request.expiresAt ?? '') > this.clock.now().getTime()) return;
    throw new InvalidStateTransitionError(
      `approval "${request.approvalId}" has expired; submit the request again`,
      { approvalId: request.approvalId, expiresAt: request.expiresAt ?? null },
    );
  }
}
