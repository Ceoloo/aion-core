import type {
  IssueCredentialResult,
  RevokeCredentialResult,
  UseCredentialResult,
} from '../contracts/secret-broker.js';

/**
 * SecretBroker port (AIO-174). A vault-backed implementation lives outside
 * Core. Every implementation must:
 *
 *  - never return, log, record or throw a secret value;
 *  - never let an operation's own error out, since it may quote the secret;
 *  - keep tenants and environments apart when looking a secret up;
 *  - ask for authorization at issue AND at each use, and check revocation and
 *    expiry immediately before the secret is read;
 *  - refuse with a result, never an exception.
 *
 * Inputs are `unknown` because they are validated here, not trusted.
 */
export interface SecretBroker {
  /** Takes an `IssueCredentialRequest`. */
  issue(input: unknown): Promise<IssueCredentialResult>;
  /** Takes a `UseCredentialRequest`; runs the handle's operation inside. */
  use(input: unknown): Promise<UseCredentialResult>;
  /** Takes a `RevokeCredentialRequest`. Idempotent. */
  revoke(input: unknown): Promise<RevokeCredentialResult>;
}
