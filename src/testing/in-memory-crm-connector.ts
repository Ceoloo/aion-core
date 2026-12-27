import {
  CrmConnection,
  CrmConnectorDescriptor,
  CrmDisconnectRequest,
  crmExternalProvenance,
  crmRefusal,
  crmWriteFingerprint,
  findRawCrmCredentials,
  preflightCrmRequest,
  type CrmDisconnectReceipt,
  type CrmDisconnectResult,
  type CrmFieldPatch,
  type CrmInboundChange,
  type CrmPullRequest,
  type CrmPullResult,
  type CrmReadRequest,
  type CrmReadResult,
  type CrmReconcileRequest,
  type CrmReconcileResult,
  type CrmRecordKind,
  type CrmRemoteLink,
  type CrmRemoteRecord,
  type CrmRemoteTarget,
  type CrmSearchRequest,
  type CrmSearchResult,
  type CrmSyncCursor,
  type CrmWriteRequest,
  type CrmWriteResult,
} from '../contracts/crm-connector.js';
import { systemClock, type Clock } from '../observability/clock.js';
import type { CrmConnector } from '../ports/crm-connector.js';

interface RemoteRow {
  kind: CrmRecordKind;
  target: CrmRemoteTarget;
  /** Order of creation, so a full read can page without skipping rows. */
  created: number;
  revision: number;
  updatedAt: string;
  fields: CrmFieldPatch;
  links: CrmRemoteLink[];
}

interface RemoteChange {
  sequence: number;
  change: 'upsert' | 'delete';
  row: RemoteRow;
}

interface Workspace {
  rows: Map<string, RemoteRow>;
  feed: RemoteChange[];
  /** Feed entries at or below this sequence are no longer available. */
  trimmedTo: number;
}

/**
 * A pretend CRM holding several workspaces. Synthetic data only; no network.
 * Several connectors can share one, which is what makes isolation testable.
 */
export class InMemoryCrmRemote {
  private readonly workspaces = new Map<string, Workspace>();
  private sequence = 0;
  /** Writes the pretend CRM really performed, per workspace. */
  private readonly writes = new Map<string, number>();

  constructor(private readonly clock: Clock = systemClock) {}

  writeCount(workspaceRef: string): number {
    return this.writes.get(workspaceRef) ?? 0;
  }

  get(workspaceRef: string, kind: CrmRecordKind, externalId: string): RemoteRow | undefined {
    const row = this.workspace(workspaceRef).rows.get(externalId);
    return row?.kind === kind ? structuredClone(row) : undefined;
  }

  list(workspaceRef: string, kind: CrmRecordKind): RemoteRow[] {
    return [...this.workspace(workspaceRef).rows.values()]
      .filter((row) => row.kind === kind)
      .map((row) => structuredClone(row));
  }

  /** Create or edit a row as someone working in the CRM itself would. */
  put(
    workspaceRef: string,
    kind: CrmRecordKind,
    fields: CrmFieldPatch,
    options: { externalId?: string; links?: CrmRemoteLink[] } = {},
  ): RemoteRow {
    const workspace = this.workspace(workspaceRef);
    this.sequence += 1;
    const externalId = options.externalId ?? `ext-${this.sequence}`;
    const previous = workspace.rows.get(externalId);
    const row: RemoteRow = {
      kind,
      target: { objectType: kind, externalId },
      created: previous?.created ?? this.sequence,
      revision: (previous?.revision ?? 0) + 1,
      updatedAt: this.clock.isoNow(),
      fields: Object.fromEntries(
        Object.entries({ ...previous?.fields, ...structuredClone(fields) }).filter(
          ([, value]) => value !== null,
        ),
      ),
      links: structuredClone(options.links ?? previous?.links ?? []),
    };
    workspace.rows.set(externalId, row);
    this.record(workspaceRef, 'upsert', row);
    return structuredClone(row);
  }

  remove(workspaceRef: string, externalId: string): void {
    const workspace = this.workspace(workspaceRef);
    const row = workspace.rows.get(externalId);
    if (!row) return;
    this.sequence += 1;
    workspace.rows.delete(externalId);
    this.record(workspaceRef, 'delete', {
      ...row,
      revision: row.revision + 1,
      updatedAt: this.clock.isoNow(),
      fields: {},
      links: [],
    });
  }

  /** Changes after `after`, or `null` when that part of the feed is gone. */
  changesAfter(workspaceRef: string, kind: CrmRecordKind, after: number): RemoteChange[] | null {
    const workspace = this.workspace(workspaceRef);
    if (after < workspace.trimmedTo) return null;
    return workspace.feed
      .filter((entry) => entry.row.kind === kind && entry.sequence > after)
      .map((entry) => structuredClone(entry));
  }

  /** Forget the feed so far, as a provider with limited history does. */
  trimFeed(workspaceRef: string): void {
    this.workspace(workspaceRef).trimmedTo = this.sequence;
  }

  latestSequence(): number {
    return this.sequence;
  }

  countWrite(workspaceRef: string): void {
    this.writes.set(workspaceRef, this.writeCount(workspaceRef) + 1);
  }

  private record(workspaceRef: string, change: 'upsert' | 'delete', row: RemoteRow): void {
    this.workspace(workspaceRef).feed.push({
      sequence: this.sequence,
      change,
      row: structuredClone(row),
    });
  }

  private workspace(ref: string): Workspace {
    let workspace = this.workspaces.get(ref);
    if (!workspace) {
      workspace = { rows: new Map(), feed: [], trimmedTo: 0 };
      this.workspaces.set(ref, workspace);
    }
    return workspace;
  }
}

export interface InMemoryCrmConnectorOptions {
  descriptor: CrmConnectorDescriptor;
  connection: CrmConnection;
  remote: InMemoryCrmRemote;
  clock?: Clock;
}

type Attempt = { fingerprint: string } & (
  | { state: 'applied'; result: Extract<CrmWriteResult, { status: 'applied' }> }
  | { state: 'unknown'; actual: Extract<CrmWriteResult, { status: 'applied' }> | null }
  | { state: 'not_applied' }
);

/** Reference {@link CrmConnector}: the contract, with nothing real behind it. */
export class InMemoryCrmConnector implements CrmConnector {
  readonly descriptor: CrmConnectorDescriptor;
  private current: CrmConnection;
  private readonly remote: InMemoryCrmRemote;
  private readonly clock: Clock;
  private readonly attempts = new Map<string, Attempt>();
  private receipt: CrmDisconnectReceipt | undefined;
  private lost: 'applied' | 'not_applied' | undefined;

  constructor(options: InMemoryCrmConnectorOptions) {
    this.descriptor = CrmConnectorDescriptor.parse(options.descriptor);
    this.current = CrmConnection.parse(options.connection);
    this.remote = options.remote;
    this.clock = options.clock ?? systemClock;
  }

  get connection(): CrmConnection {
    return structuredClone(this.current);
  }

  /** Lose the response to the next write, whether or not the CRM applied it. */
  loseNextWriteResponse(actually: 'applied' | 'not_applied'): void {
    this.lost = actually;
  }

  async read(input: CrmReadRequest): Promise<CrmReadResult> {
    const check = this.preflight('read', input);
    if (!check.ok) return check.refusal;
    const { kind, target } = check.request;
    const row = this.find(kind, target);
    return row
      ? { status: 'ok', record: this.toRemoteRecord(row) }
      : crmRefusal('NOT_FOUND', 'no such record in this workspace');
  }

  async search(input: CrmSearchRequest): Promise<CrmSearchResult> {
    const check = this.preflight('search', input);
    if (!check.ok) return check.refusal;
    const { kind, match, limit } = check.request;
    const found = this.remote
      .list(this.current.workspaceRef, kind)
      .filter((row) => Object.entries(match).every(([field, value]) => row.fields[field] === value));
    return {
      status: 'ok',
      records: found.slice(0, limit).map((row) => this.toRemoteRecord(row)),
      truncated: found.length > limit,
    };
  }

  async pullChanges(input: CrmPullRequest): Promise<CrmPullResult> {
    const check = this.preflight('pull_changes', input);
    if (!check.ok) return check.refusal;
    const { kind, cursor, limit } = check.request;

    // A full read lists what exists now, then continues with later changes.
    const position = cursor ? parsePosition(cursor.position) : { full: 0, after: 0 };
    if (!position) return crmRefusal('INVALID_REQUEST', 'the cursor was not issued here');
    if (position.full !== undefined) {
      const until = position.after || this.remote.latestSequence();
      const { full } = position;
      const rows = this.remote
        .list(this.current.workspaceRef, kind)
        .filter((row) => row.created > full);
      const slice = rows.slice(0, limit);
      const next = slice.at(-1)?.created ?? full;
      const hasMore = rows.length > slice.length;
      return {
        status: 'ok',
        changes: slice.map((row) => this.toChange('upsert', row)),
        nextCursor: this.cursor(kind, hasMore ? `full:${next}:${until}` : `feed:${until}`),
        hasMore,
      };
    }
    const changes = this.remote.changesAfter(this.current.workspaceRef, kind, position.after);
    if (!changes) return crmRefusal('CURSOR_STALE', 'that history is gone; start a full read');
    const slice = changes.slice(0, limit);
    const last = slice.at(-1)?.sequence ?? position.after;
    return {
      status: 'ok',
      changes: slice.map((entry) => this.toChange(entry.change, entry.row)),
      nextCursor: this.cursor(kind, `feed:${last}`),
      hasMore: changes.length > slice.length,
    };
  }

  async write(input: CrmWriteRequest): Promise<CrmWriteResult> {
    const check = this.preflight('write', input);
    if (!check.ok) return check.refusal;
    const { request } = check;
    const fingerprint = crmWriteFingerprint(request);
    const earlier = this.attempts.get(request.idempotencyKey);
    if (earlier) {
      if (earlier.fingerprint !== fingerprint) {
        return crmRefusal('IDEMPOTENCY_KEY_REUSED', 'this key was used for a different write');
      }
      if (earlier.state === 'applied') return { ...earlier.result, replayed: true };
      if (earlier.state === 'unknown') return unknownWrite(request.idempotencyKey);
    }

    if (request.target) {
      const row = this.find(request.kind, request.target);
      if (!row) return crmRefusal('NOT_FOUND', 'no such record in this workspace');
      if (String(row.revision) !== request.expectedExternalVersion) {
        return { status: 'conflict', currentExternalVersion: String(row.revision) };
      }
    }

    const lost = this.lost;
    this.lost = undefined;
    if (lost === 'not_applied') {
      this.attempts.set(request.idempotencyKey, { fingerprint, state: 'unknown', actual: null });
      return unknownWrite(request.idempotencyKey);
    }
    const result = this.perform(request);
    if (lost === 'applied') {
      this.attempts.set(request.idempotencyKey, { fingerprint, state: 'unknown', actual: result });
      return unknownWrite(request.idempotencyKey);
    }
    this.attempts.set(request.idempotencyKey, { fingerprint, state: 'applied', result });
    return result;
  }

  async reconcileWrite(input: CrmReconcileRequest): Promise<CrmReconcileResult> {
    const check = this.preflight('reconcile_write', input);
    if (!check.ok) return check.refusal;
    const key = check.request.idempotencyKey;
    const attempt = this.attempts.get(key);
    if (!attempt) return { status: 'unknown', message: 'this connector never saw that write' };
    if (attempt.state === 'not_applied') return { status: 'not_applied' };
    const applied = attempt.state === 'applied' ? attempt.result : attempt.actual;
    if (!applied) {
      this.attempts.set(key, { fingerprint: attempt.fingerprint, state: 'not_applied' });
      return { status: 'not_applied' };
    }
    this.attempts.set(key, {
      fingerprint: attempt.fingerprint,
      state: 'applied',
      result: applied,
    });
    const { target, externalVersion } = applied;
    return { status: 'applied', target, ...(externalVersion ? { externalVersion } : {}) };
  }

  async disconnect(input: CrmDisconnectRequest): Promise<CrmDisconnectResult> {
    if (input.tenantId !== this.current.tenantId) {
      return crmRefusal('TENANT_MISMATCH', 'this connection belongs to another tenant');
    }
    if (input.connectionId !== this.current.connectionId) {
      return crmRefusal('CONNECTION_MISMATCH', 'the request names another connection');
    }
    if (findRawCrmCredentials(input).length > 0) {
      return crmRefusal('RAW_CREDENTIAL_REJECTED', 'the request contains a raw credential');
    }
    if (!CrmDisconnectRequest.safeParse(input).success) {
      return crmRefusal('INVALID_REQUEST', 'the disconnect request is invalid');
    }
    if (this.receipt) return structuredClone(this.receipt);
    const disconnectedAt = this.clock.isoNow();
    this.current = { ...this.current, status: 'disconnected', disconnectedAt };
    this.receipt = {
      status: 'disconnected',
      tenantId: this.current.tenantId,
      connectionId: this.current.connectionId,
      disconnectedAt,
      // Nothing here can revoke a stored credential, so it does not claim to.
      credential: 'revocation_pending',
      unresolvedWrites: [...this.attempts]
        .filter(([, attempt]) => attempt.state === 'unknown')
        .map(([key]) => key),
    };
    return structuredClone(this.receipt);
  }

  private preflight<T extends Parameters<typeof preflightCrmRequest>[0]>(type: T, input: unknown) {
    return preflightCrmRequest(type, input, {
      connection: this.current,
      descriptor: this.descriptor,
      now: this.clock.now(),
    });
  }

  private find(kind: CrmRecordKind, target: CrmRemoteTarget): RemoteRow | undefined {
    const row = this.remote.get(this.current.workspaceRef, kind, target.externalId);
    return row?.target.objectType === target.objectType ? row : undefined;
  }

  private perform(
    request: CrmWriteRequest,
  ): Extract<CrmWriteResult, { status: 'applied' }> {
    const { workspaceRef } = this.current;
    this.remote.countWrite(workspaceRef);
    if (request.operation === 'delete' && request.target) {
      this.remote.remove(workspaceRef, request.target.externalId);
      return { status: 'applied', target: request.target, replayed: false };
    }
    const row = this.remote.put(workspaceRef, request.kind, request.fields, {
      ...(request.target ? { externalId: request.target.externalId } : {}),
      ...(request.links.length > 0 ? { links: request.links } : {}),
    });
    return {
      status: 'applied',
      target: row.target,
      externalVersion: String(row.revision),
      replayed: false,
    };
  }

  private toRemoteRecord(row: RemoteRow): CrmRemoteRecord {
    return {
      tenantId: this.current.tenantId,
      connectionId: this.current.connectionId,
      kind: row.kind,
      target: row.target,
      externalVersion: String(row.revision),
      externalUpdatedAt: row.updatedAt,
      dataClass: this.current.dataClass,
      fields: row.fields,
      links: row.links,
      provenance: crmExternalProvenance({
        connectionId: this.current.connectionId,
        target: row.target,
        observedAt: this.clock.isoNow(),
      }),
    };
  }

  private toChange(change: 'upsert' | 'delete', row: RemoteRow): CrmInboundChange {
    return {
      ...this.toRemoteRecord(row),
      change,
      // Derived from the record version, so any redelivery has the same id.
      deliveryId: `${row.target.objectType}:${row.target.externalId}:${row.revision}`,
    };
  }

  private cursor(kind: CrmRecordKind, position: string): CrmSyncCursor {
    return {
      tenantId: this.current.tenantId,
      connectionId: this.current.connectionId,
      kind,
      position,
      issuedAt: this.clock.isoNow(),
    };
  }
}

function unknownWrite(idempotencyKey: string): CrmWriteResult {
  return {
    status: 'unknown',
    idempotencyKey,
    message: 'no response; the CRM may have applied it',
  };
}

function parsePosition(position: string): { full?: number; after: number } | null {
  const full = /^full:(\d+):(\d+)$/.exec(position);
  if (full) return { full: Number(full[1]), after: Number(full[2]) };
  const feed = /^feed:(\d+)$/.exec(position);
  return feed ? { after: Number(feed[1]) } : null;
}
