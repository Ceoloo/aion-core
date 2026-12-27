import { canonicalJson } from '../contracts/canonical-json.js';
import type { RegistryEnvironment } from '../contracts/agent-registry.js';
import type { ExecutionId } from '../contracts/identifiers.js';
import type { KernelRequest } from '../contracts/policy-kernel.js';
import {
  BrokerOperationName,
  CredentialHandle,
  IssueCredentialRequest,
  RevokeCredentialRequest,
  SecretRef,
  UseCredentialRequest,
  type IssueCredentialResult,
  type RevokeCredentialResult,
  type SecretBrokerReasonCode,
  type SecretBrokerRecord,
  type UseCredentialResult,
} from '../contracts/secret-broker.js';
import type { Clock } from '../observability/clock.js';
import {
  isPositiveDuration,
  readClock,
  requestProblem,
  safeLookup,
  withinWindow,
  type GovernanceLookup,
} from '../policy/governance-support.js';
import type { SecretBroker } from '../ports/secret-broker.js';

/** Every value must start with this, so a real credential is not accepted. */
export const SYNTHETIC_SECRET_PREFIX = 'synthetic-';

export interface SyntheticSecret {
  tenantId: string;
  environment: Exclude<RegistryEnvironment, 'production'>;
  secretRef: string;
  value: string;
}

export interface InMemorySecretBrokerConfig {
  clock: Clock;
  /** Mints `crh_…` ids. */
  newHandleId: () => string;
  /**
   * Runtime's decision, for example built on `evaluateCapabilityGrant`. Asked
   * at issue and again at each use. Only literal `true` counts.
   */
  authorize: GovernanceLookup<{
    request: KernelRequest;
    executionId: ExecutionId;
    secretRef: string;
    operation: string;
  }>;
  maxTtlMs: number;
  secrets: readonly SyntheticSecret[];
  /** Trusted code, and the only code that sees a secret. */
  operations: Readonly<
    Record<string, (secret: string, input: unknown) => unknown>
  >;
}

const REASON_TEXT: Record<SecretBrokerReasonCode, string> = {
  malformed_request: 'the broker request is malformed',
  broker_misconfigured: 'the clock, id source or lifetime limit is unusable',
  stale_identity: 'the actor verification is expired or not yet valid',
  tenant_mismatch: 'the actor, resource and credential are not in one tenant',
  environment_mismatch: 'the actor or credential is for another environment',
  not_authorized: 'the request is not authorized',
  authorization_unavailable: 'authorization could not be confirmed',
  unknown_secret: 'no such secret in this tenant and environment',
  unknown_operation: 'the broker has no such operation',
  lifetime_exceeded: 'the requested lifetime is longer than allowed',
  unknown_handle: 'the credential handle does not exist',
  scope_mismatch: 'the credential handle does not cover this request',
  handle_expired: 'the credential handle has expired',
  handle_revoked: 'the credential handle is revoked',
  operation_failed: 'the operation failed; details are withheld',
  secret_in_output: 'the operation output contained the secret and was withheld',
};

const secretKey = (tenantId: string, environment: string, ref: string) =>
  JSON.stringify([tenantId, environment, ref]);

type Parsed = Partial<
  Pick<SecretBrokerRecord, 'tenantId' | 'actorRef' | 'executionId' | 'handleId' | 'secretRef'>
>;

/**
 * Reference {@link SecretBroker} for tests (AIO-174). SYNTHETIC VALUES ONLY: it
 * refuses production and any value without {@link SYNTHETIC_SECRET_PREFIX}.
 * It keeps nothing durable and does not encrypt, so it is not a vault.
 *
 * State is in `#private` fields, which JSON.stringify, console.log and
 * util.inspect cannot reach; a TypeScript `private` field would be printed.
 */
export class InMemorySecretBroker implements SecretBroker {
  readonly #config: Omit<InMemorySecretBrokerConfig, 'secrets' | 'operations'>;
  readonly #operations: ReadonlyMap<string, (s: string, i: unknown) => unknown>;
  readonly #secrets = new Map<string, string>();
  readonly #handles = new Map<string, CredentialHandle>();
  readonly #revoked = new Set<string>();
  readonly #records: SecretBrokerRecord[] = [];

  constructor(config: InMemorySecretBrokerConfig) {
    const { secrets, operations, ...rest } = config;
    this.#config = rest;
    this.#operations = new Map(
      Object.entries(operations).map(([name, run]) => [
        BrokerOperationName.parse(name),
        run,
      ]),
    );
    for (const secret of secrets) this.setSecret(secret);
  }

  /** Add or rotate a secret. Handles name it, so they follow a rotation. */
  setSecret(secret: SyntheticSecret): void {
    const { tenantId, environment, secretRef, value } = secret;
    if (
      (environment as string) === 'production' ||
      !value.startsWith(SYNTHETIC_SECRET_PREFIX) ||
      value.length < SYNTHETIC_SECRET_PREFIX.length + 8
    ) {
      throw new Error('InMemorySecretBroker accepts synthetic test secrets only');
    }
    if (!SecretRef.safeParse(secretRef).success) {
      throw new Error('secretRef must look like "vault:<key>"');
    }
    this.#secrets.set(secretKey(tenantId, environment, secretRef), value);
  }

  /** Metadata-only audit records, oldest first. */
  records(): SecretBrokerRecord[] {
    return this.#records.map((r) => ({ ...r }));
  }

  async issue(input: unknown): Promise<IssueCredentialResult> {
    const known: Parsed = {};
    const refuse = (code: SecretBrokerReasonCode) =>
      this.#refuse('issue', code, known);
    let parsed: IssueCredentialRequest;
    try {
      parsed = IssueCredentialRequest.parse(input);
    } catch {
      return refuse('malformed_request');
    }
    const { request, executionId, secretRef, operation, ttlMs } = parsed;
    const { tenantId, environment, actor } = request;
    Object.assign(known, { tenantId, actorRef: actor.actorRef, executionId, secretRef });

    const denied = await this.#authorizationProblem({
      request,
      executionId,
      secretRef,
      operation,
    });
    if (denied) return refuse(denied);

    const nowMs = readClock(this.#config.clock);
    if (nowMs === undefined || !isPositiveDuration(this.#config.maxTtlMs)) {
      return refuse('broker_misconfigured');
    }
    const problem = requestProblem(request, nowMs);
    if (problem) return refuse(problem);
    if (ttlMs > this.#config.maxTtlMs) return refuse('lifetime_exceeded');
    if (!this.#operations.has(operation)) return refuse('unknown_operation');
    if (!this.#secrets.has(secretKey(tenantId, environment, secretRef))) {
      return refuse('unknown_secret');
    }

    let handle: CredentialHandle;
    try {
      handle = CredentialHandle.parse({
        handleId: this.#config.newHandleId(),
        secretRef,
        operation,
        tenantId,
        environment,
        missionId: request.missionId,
        executionId,
        actorKind: actor.actorKind,
        actorRef: actor.actorRef,
        capability: request.capability,
        resourceRef: request.resource.resourceRef,
        issuedAt: new Date(nowMs).toISOString(),
        // Never outlives the identity it was issued to.
        expiresAt: new Date(
          Math.min(nowMs + ttlMs, Date.parse(actor.expiresAt)),
        ).toISOString(),
      });
    } catch {
      return refuse('broker_misconfigured');
    }
    if (this.#handles.has(handle.handleId)) return refuse('broker_misconfigured');
    this.#handles.set(handle.handleId, handle);
    this.#record('issue', 'ok', { ...known, handleId: handle.handleId });
    return { allowed: true, handle: { ...handle } };
  }

  async use(input: unknown): Promise<UseCredentialResult> {
    const known: Parsed = {};
    const refuse = (code: SecretBrokerReasonCode) =>
      this.#refuse('use', code, known);
    let parsed: UseCredentialRequest;
    try {
      parsed = UseCredentialRequest.parse(input);
    } catch {
      return refuse('malformed_request');
    }
    const { handleId, request, executionId } = parsed;
    const { tenantId, environment, actor } = request;
    Object.assign(known, { tenantId, actorRef: actor.actorRef, executionId, handleId });

    const handle = this.#handles.get(handleId);
    // The same answer for "absent" and "another tenant's", so ids leak nothing.
    if (!handle || handle.tenantId !== tenantId) return refuse('unknown_handle');
    const { secretRef, operation } = handle;
    known.secretRef = secretRef;
    if (handle.environment !== environment) return refuse('environment_mismatch');
    if (
      handle.executionId !== executionId ||
      handle.missionId !== request.missionId ||
      handle.actorKind !== actor.actorKind ||
      handle.actorRef !== actor.actorRef ||
      handle.capability !== request.capability ||
      handle.resourceRef !== request.resource.resourceRef
    ) {
      return refuse('scope_mismatch');
    }
    const denied = await this.#authorizationProblem({
      request,
      executionId,
      secretRef,
      operation,
    });
    if (denied) return refuse(denied);

    // Nothing is awaited between here and the operation starting.
    const nowMs = readClock(this.#config.clock);
    if (nowMs === undefined) return refuse('broker_misconfigured');
    const problem = requestProblem(request, nowMs);
    if (problem) return refuse(problem);
    if (this.#revoked.has(handleId)) return refuse('handle_revoked');
    if (!withinWindow(handle.issuedAt, handle.expiresAt, nowMs)) {
      return refuse('handle_expired');
    }
    const secret = this.#secrets.get(secretKey(tenantId, environment, secretRef));
    const run = this.#operations.get(operation);
    if (secret === undefined) return refuse('unknown_secret');
    if (!run) return refuse('unknown_operation');

    let serialised: string;
    try {
      const output = await run(secret, parsed.input);
      // Plain JSON only, so there is nowhere for a secret to hide from the scan.
      serialised = canonicalJson(output ?? null);
    } catch {
      return refuse('operation_failed');
    }
    const forms = [
      JSON.stringify(secret).slice(1, -1),
      encodeURIComponent(secret),
      Buffer.from(secret).toString('hex'),
    ];
    if (forms.some((form) => serialised.includes(form))) {
      return refuse('secret_in_output');
    }
    this.#record('use', 'ok', known);
    return { allowed: true, output: JSON.parse(serialised) as unknown };
  }

  async revoke(input: unknown): Promise<RevokeCredentialResult> {
    const known: Parsed = {};
    const refuse = (code: SecretBrokerReasonCode) =>
      this.#refuse('revoke', code, known);
    let parsed: RevokeCredentialRequest;
    try {
      parsed = RevokeCredentialRequest.parse(input);
    } catch {
      return refuse('malformed_request');
    }
    const { handleId, tenantId, revokedBy } = parsed;
    Object.assign(known, { tenantId, actorRef: revokedBy.actorRef, handleId });
    if (revokedBy.tenantId !== tenantId) return refuse('tenant_mismatch');
    const nowMs = readClock(this.#config.clock);
    if (nowMs === undefined) return refuse('broker_misconfigured');
    if (!withinWindow(revokedBy.verifiedAt, revokedBy.expiresAt, nowMs)) {
      return refuse('stale_identity');
    }
    const handle = this.#handles.get(handleId);
    if (!handle || handle.tenantId !== tenantId) return refuse('unknown_handle');
    known.secretRef = handle.secretRef;
    known.executionId = handle.executionId;

    const replayed = this.#revoked.has(handleId);
    this.#revoked.add(handleId);
    this.#record('revoke', 'ok', known);
    return { allowed: true, replayed };
  }

  async #authorizationProblem(
    key: Parameters<InMemorySecretBrokerConfig['authorize']>[0],
  ): Promise<SecretBrokerReasonCode | undefined> {
    const answer = await safeLookup(this.#config.authorize, key);
    if (!answer.ok) return 'authorization_unavailable';
    return answer.value === true ? undefined : 'not_authorized';
  }

  #refuse(
    event: SecretBrokerRecord['event'],
    reasonCode: SecretBrokerReasonCode,
    known: Parsed,
  ): { allowed: false; reasonCode: SecretBrokerReasonCode; reason: string } {
    this.#record(event, reasonCode, known);
    return { allowed: false, reasonCode, reason: REASON_TEXT[reasonCode] };
  }

  #record(
    event: SecretBrokerRecord['event'],
    outcome: SecretBrokerRecord['outcome'],
    known: Parsed,
  ): void {
    this.#records.push({
      event,
      outcome,
      // An unusable clock must not lose the record; the epoch marks it.
      at: new Date(readClock(this.#config.clock) ?? 0).toISOString(),
      tenantId: known.tenantId ?? null,
      actorRef: known.actorRef ?? null,
      executionId: known.executionId ?? null,
      handleId: known.handleId ?? null,
      secretRef: known.secretRef ?? null,
    });
  }
}
