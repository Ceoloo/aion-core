import type {
  ApprovalRequest,
  ApprovalStatus,
} from '../contracts/approval.js';
import type { ApprovalId } from '../contracts/identifiers.js';

/**
 * ApprovalStore port.
 *
 * Persists human-gate requests and their decisions. Because the store holds the
 * proposed command, a paused run can be resumed deterministically after a human
 * decides. Phase 1 uses an in-memory store; no UI, Slack, email, or external
 * notification infrastructure is built — only the contract is proven.
 */
export interface ApprovalStore {
  get(id: ApprovalId): Promise<ApprovalRequest | undefined>;
  save(request: ApprovalRequest): Promise<void>;
  /**
   * Atomically replace the stored request, but only while it still has
   * `expectedStatus` and has not been consumed. Returns false, changing
   * nothing, when it does not. Of several concurrent callers (also in different
   * processes) exactly one gets true; that is what makes a decision final and
   * an approval single-use.
   */
  compareAndSave(
    request: ApprovalRequest,
    expectedStatus: ApprovalStatus,
  ): Promise<boolean>;
  /** List requests, optionally filtered by status (e.g. pending). */
  list(status?: ApprovalStatus): Promise<ApprovalRequest[]>;
}
