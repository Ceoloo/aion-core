import type {
  CrmConnection,
  CrmConnectorDescriptor,
  CrmDisconnectRequest,
  CrmDisconnectResult,
  CrmPullRequest,
  CrmPullResult,
  CrmReadRequest,
  CrmReadResult,
  CrmReconcileRequest,
  CrmReconcileResult,
  CrmSearchRequest,
  CrmSearchResult,
  CrmWriteRequest,
  CrmWriteResult,
} from '../contracts/crm-connector.js';

/**
 * CrmConnector port (AIO-143).
 *
 * One instance serves one connection: one tenant, one CRM workspace. A tenant
 * with no connector is a supported state; canonical records do not depend on it.
 *
 * Every method exists on every connector. One that is not declared in
 * `descriptor` returns a `CAPABILITY_UNSUPPORTED` refusal before any provider
 * call. Run `preflightCrmRequest` first in each method to get that and the
 * tenant, data-class and credential checks.
 *
 * Expected outcomes are returned, not thrown. A lost response to a write is
 * `unknown`, never `failed`.
 */
export interface CrmConnector {
  readonly descriptor: CrmConnectorDescriptor;
  /** Current state. Carries a credential reference, never a credential. */
  readonly connection: CrmConnection;
  read(request: CrmReadRequest): Promise<CrmReadResult>;
  search(request: CrmSearchRequest): Promise<CrmSearchResult>;
  pullChanges(request: CrmPullRequest): Promise<CrmPullResult>;
  write(request: CrmWriteRequest): Promise<CrmWriteResult>;
  /** Look at the provider to settle a write. Never sends the write again. */
  reconcileWrite(request: CrmReconcileRequest): Promise<CrmReconcileResult>;
  /** Safe to call twice; the second call returns the first receipt. */
  disconnect(request: CrmDisconnectRequest): Promise<CrmDisconnectResult>;
}
