import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  hashExternalResult,
  type ExternalSideEffectStatus,
} from './external-side-effect.js';
import { ActorId, ApprovalId, ExecutionId } from './identifiers.js';
import { createProvenance, Provenance } from './provenance.js';

/**
 * CRM connector contract (AIO-143).
 *
 * AION owns what a customer, lead, opportunity and activity mean. A CRM product
 * is an optional connector behind this contract: it can be absent, replaced or
 * disconnected without changing a canonical record's identity or meaning.
 *
 * Rules every connector is held to:
 *  - it declares what it supports, and refuses the rest. It never simulates an
 *    operation or invents a record to look complete;
 *  - it is not authority. Policy, risk and approval have already been decided;
 *  - it receives credential references, never credential values;
 *  - it never resolves a conflict itself. There is no last-write-wins;
 *  - a write whose outcome is unknown is reported as unknown, never as failed.
 *
 * Contract only: nothing in Core or Runtime calls this yet. See
 * docs/crm-connector-contract.md.
 */
export const CRM_CONTRACT_VERSION = '1' as const;

// ── Shared vocabulary ───────────────────────────────────────────────────────

export const CRM_RECORD_KINDS = ['customer', 'lead', 'opportunity', 'activity'] as const;
export const CrmRecordKind = z.enum(CRM_RECORD_KINDS);
export type CrmRecordKind = z.infer<typeof CrmRecordKind>;

/** Which world a record belongs to. Classes never mix on one connection. */
export const CRM_DATA_CLASSES = ['production', 'synthetic', 'test', 'fixture'] as const;
export const CrmDataClass = z.enum(CRM_DATA_CLASSES);
export type CrmDataClass = z.infer<typeof CrmDataClass>;

/**
 * An AION-minted record id: opaque, prefixed, never a provider id. The prefix
 * per kind is not fixed here; that belongs to the canonical-entity decision.
 */
export const CrmRecordId = z
  .string()
  .regex(/^[a-z]{2,8}_[A-Za-z0-9-]{1,64}$/, 'expected an AION id such as "cus_…"')
  .brand('CrmRecordId');
export type CrmRecordId = z.infer<typeof CrmRecordId>;

/** One tenant's link to one workspace in one CRM product. */
export const CrmConnectionId = z
  .string()
  .regex(/^crmc_[A-Za-z0-9-]{1,64}$/, 'CrmConnectionId must start with "crmc_"')
  .brand('CrmConnectionId');
export type CrmConnectionId = z.infer<typeof CrmConnectionId>;

export function newCrmConnectionId(): CrmConnectionId {
  return `crmc_${randomUUID()}` as CrmConnectionId;
}

const Id = z.string().min(1).max(256);
const Text = z.string().min(1).max(500);
const Timestamp = z.string().datetime();
const scope = { tenantId: Id, connectionId: CrmConnectionId };

// ── Canonical fields ────────────────────────────────────────────────────────

const CustomerFields = z
  .object({
    displayName: Text,
    partyType: z.enum(['person', 'organization']),
    firstName: Text.optional(),
    lastName: Text.optional(),
    companyName: Text.optional(),
    email: z.string().email().optional(),
    phone: z.string().min(3).max(40).optional(),
    lifecycleStage: Text.optional(),
    ownerRef: Id.optional(),
    tags: z.array(Text).max(200).optional(),
  })
  .strict();

const LeadFields = z
  .object({
    displayName: Text,
    email: z.string().email().optional(),
    phone: z.string().min(3).max(40).optional(),
    source: Text,
    status: z.enum(['new', 'working', 'qualified', 'disqualified', 'converted']),
    /** Pointer to why the lead was qualified or not, never the evidence itself. */
    qualificationEvidenceRef: Id.optional(),
    ownerRef: Id.optional(),
  })
  .strict();

const OpportunityFields = z
  .object({
    name: Text,
    pipelineRef: Id.optional(),
    stage: Text,
    status: z.enum(['open', 'won', 'lost', 'abandoned']),
    /** Integer minor units with a currency. A bare number is not a value. */
    value: z
      .object({
        amountMinor: z.number().int().safe(),
        currency: z.string().regex(/^[A-Z]{3}$/),
      })
      .strict()
      .optional(),
    ownerRef: Id.optional(),
    expectedCloseAt: Timestamp.optional(),
    lostReason: Text.optional(),
  })
  .strict();

const ActivityFields = z
  .object({
    activityType: z.enum(['note', 'task', 'call', 'meeting', 'message']),
    subject: Text.optional(),
    body: z.string().max(20_000).optional(),
    occurredAt: Timestamp,
    dueAt: Timestamp.optional(),
    completed: z.boolean().optional(),
    ownerRef: Id.optional(),
  })
  .strict();

/** The canonical fields of each kind. Unknown fields are rejected, not dropped. */
export const CRM_FIELD_SCHEMAS = {
  customer: CustomerFields,
  lead: LeadFields,
  opportunity: OpportunityFields,
  activity: ActivityFields,
} as const;

export function crmFieldNames(kind: CrmRecordKind): string[] {
  return Object.keys(CRM_FIELD_SCHEMAS[kind].shape);
}

/** A partial set of canonical fields. `null` means "cleared". */
export type CrmFieldPatch = Record<string, unknown>;

const PATCH_SCHEMAS: Record<CrmRecordKind, z.ZodTypeAny> = {
  customer: patchOf(CustomerFields),
  lead: patchOf(LeadFields),
  opportunity: patchOf(OpportunityFields),
  activity: patchOf(ActivityFields),
};

function patchOf(schema: z.ZodObject<z.ZodRawShape>): z.ZodTypeAny {
  const shape: z.ZodRawShape = {};
  for (const [name, field] of Object.entries(schema.shape)) {
    shape[name] = field.nullable().optional();
  }
  return z.object(shape).strict();
}

function checkFields(schema: z.ZodTypeAny, fields: unknown, ctx: z.RefinementCtx): void {
  const parsed = schema.safeParse(fields);
  if (parsed.success) return;
  for (const issue of parsed.error.issues) {
    ctx.addIssue({ ...issue, path: ['fields', ...issue.path] });
  }
}

// ── Canonical records ───────────────────────────────────────────────────────

/**
 * Where a canonical record exists in a connected CRM. A replaced or
 * disconnected reference is closed with a reason and kept as history.
 */
export const CrmExternalReference = z
  .object({
    ...scope,
    connectorKey: Id,
    workspaceRef: Id,
    objectType: Id,
    externalId: Id,
    linkedAt: Timestamp,
    closedAt: Timestamp.optional(),
    closedReason: z
      .enum(['disconnected', 'replaced', 'remote_deleted', 'remote_merged', 'erased'])
      .optional(),
    provenance: Provenance,
  })
  .strict()
  .refine((ref) => (ref.closedAt === undefined) === (ref.closedReason === undefined), {
    message: 'closedAt and closedReason are set together',
  });
export type CrmExternalReference = z.infer<typeof CrmExternalReference>;

/** Active references only; closed ones are history. */
export function activeCrmReferences(record: CrmRecord): CrmExternalReference[] {
  return record.externalReferences.filter((ref) => ref.closedAt === undefined);
}

const recordBase = {
  schemaVersion: z.literal(CRM_CONTRACT_VERSION),
  recordId: CrmRecordId,
  tenantId: Id,
  /** Increases by one on every canonical change. */
  version: z.number().int().positive(),
  dataClass: CrmDataClass,
  externalReferences: z.array(CrmExternalReference).default([]),
  provenance: Provenance,
  createdAt: Timestamp,
  updatedAt: Timestamp,
};

/** Relations hold AION ids. Provider ids appear only in external references. */
export const CrmRecord = z
  .discriminatedUnion('kind', [
    z
      .object({ ...recordBase, kind: z.literal('customer'), fields: CustomerFields })
      .strict(),
    z
      .object({
        ...recordBase,
        kind: z.literal('lead'),
        fields: LeadFields,
        relations: z.object({ customerId: CrmRecordId.optional() }).strict(),
      })
      .strict(),
    z
      .object({
        ...recordBase,
        kind: z.literal('opportunity'),
        fields: OpportunityFields,
        relations: z
          .object({ customerId: CrmRecordId.optional(), leadId: CrmRecordId.optional() })
          .strict(),
      })
      .strict(),
    z
      .object({
        ...recordBase,
        kind: z.literal('activity'),
        fields: ActivityFields,
        relations: z
          .object({
            customerId: CrmRecordId.optional(),
            leadId: CrmRecordId.optional(),
            opportunityId: CrmRecordId.optional(),
          })
          .strict()
          .refine((r) => r.customerId || r.leadId || r.opportunityId, {
            message: 'an activity belongs to a customer, lead or opportunity',
          }),
      })
      .strict(),
  ])
  .superRefine((record, ctx) => {
    const active = new Set<string>();
    record.externalReferences.forEach((ref, index) => {
      if (ref.tenantId !== record.tenantId) {
        ctx.addIssue({
          code: 'custom',
          path: ['externalReferences', index, 'tenantId'],
          message: 'external reference belongs to another tenant',
        });
      }
      if (ref.closedAt !== undefined) return;
      const slot = JSON.stringify([ref.connectionId, ref.objectType]);
      if (active.has(slot)) {
        ctx.addIssue({
          code: 'custom',
          path: ['externalReferences', index],
          message: 'one active reference per connection and object type',
        });
      }
      active.add(slot);
    });
  });
export type CrmRecord = z.infer<typeof CrmRecord>;

// ── Credential references ───────────────────────────────────────────────────

/** Formats that are credentials wherever they appear. */
const CREDENTIAL_VALUE = new RegExp(
  [
    '\\bBearer\\s+(?=\\S*[0-9])[A-Za-z0-9._~+/-]{12,}',
    '\\bBasic\\s+(?=\\S*[0-9])[A-Za-z0-9+/]{16,}={0,2}',
    '\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.',
    '\\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}',
    '\\bgh[pousr]_[A-Za-z0-9]{20,}',
    '\\bgithub_pat_[A-Za-z0-9_]{20,}',
    '\\bxox[abeoprs]-[A-Za-z0-9-]{10,}',
    '\\b(?:AKIA|ASIA)[A-Z0-9]{16}\\b',
    '\\bpit-[0-9a-f]{8}-[0-9a-f]{4}-',
    '-----BEGIN [A-Z ]*PRIVATE KEY-----',
    '[a-z][a-z0-9+.-]*://[^\\s/:@]+:[^\\s/@]+@',
  ].join('|'),
);

const CREDENTIAL_KEY =
  /^(?:.*(?:password|passwd|secret|privatekey|apikey|accesstoken|refreshtoken|authtoken|bearertoken)|authorization|cookie|token)$/;

/** A long run mixing letters and digits: a pasted key, not a path name. */
function looksGenerated(value: string): boolean {
  return (value.match(/[A-Za-z0-9]{24,}/g) ?? []).some(
    (run) => /[A-Za-z]/.test(run) && /[0-9]/.test(run),
  );
}

/**
 * Where a credential lives, for the composition root to resolve. Never the
 * credential. Rejection messages do not repeat the rejected value.
 */
export const CrmCredentialReference = z
  .object({
    ref: z
      .string()
      .max(256)
      .regex(
        /^(?:vault|secretmanager):[A-Za-z][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/,
        'expected a reference such as "vault:crm/tenant/connection", not a credential',
      )
      .refine((ref) => !CREDENTIAL_VALUE.test(ref) && !looksGenerated(ref), {
        message: 'this looks like a raw credential; store it and pass its reference',
      }),
  })
  .strict();
export type CrmCredentialReference = z.infer<typeof CrmCredentialReference>;

/**
 * Paths inside `value` that hold what looks like a raw credential. Returns
 * paths only, so the result is safe to log. A detector, not proof of absence.
 */
export function findRawCrmCredentials(value: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<object>();
  const visit = (node: unknown, path: string): void => {
    if (typeof node === 'string') {
      if (CREDENTIAL_VALUE.test(node)) found.push(path);
      return;
    }
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    for (const [key, child] of Object.entries(node)) {
      // A key can itself be a pasted secret, so it must not reach the path.
      const badKey = CREDENTIAL_VALUE.test(key);
      const childPath = `${path}.${badKey ? '[redacted]' : key}`;
      const named =
        typeof child === 'string' &&
        child.length > 0 &&
        CREDENTIAL_KEY.test(key.toLowerCase().replace(/[^a-z]/g, ''));
      if (badKey || named) found.push(childPath);
      else visit(child, childPath);
    }
  };
  visit(value, '$');
  return found;
}

// ── Capabilities ────────────────────────────────────────────────────────────

export const CRM_CONNECTOR_OPERATIONS = [
  'read',
  'search',
  'pull_changes',
  'create',
  'update',
  'delete',
  'reconcile_write',
] as const;
export const CrmConnectorOperation = z.enum(CRM_CONNECTOR_OPERATIONS);
export type CrmConnectorOperation = z.infer<typeof CrmConnectorOperation>;

export const CrmRelation = z.enum(['customer', 'lead', 'opportunity']);
export type CrmRelation = z.infer<typeof CrmRelation>;

export const CrmKindCapability = z
  .object({
    operations: z.array(CrmConnectorOperation).min(1),
    /** Canonical fields this connector can write. Others are refused. */
    writableFields: z.array(Id).default([]),
    /** Relations this connector can set on a write. Others are refused. */
    writableLinks: z.array(CrmRelation).default([]),
    /** Canonical fields this connector can match on. */
    searchableFields: z.array(Id).default([]),
  })
  .strict();
export type CrmKindCapability = z.infer<typeof CrmKindCapability>;

/** What a connector states about itself. Anything not listed is unsupported. */
export const CrmConnectorDescriptor = z
  .object({
    contractVersion: z.literal(CRM_CONTRACT_VERSION),
    connectorKey: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    /** The provider API version or image digest this connector was tested on. */
    providerVersion: Id,
    /**
     * `atomic`: the provider rejects a write against a changed record.
     * `read_then_write`: the connector checks first, so a small race remains.
     */
    versionCheck: z.enum(['atomic', 'read_then_write']),
    kinds: z
      .object({
        customer: CrmKindCapability.optional(),
        lead: CrmKindCapability.optional(),
        opportunity: CrmKindCapability.optional(),
        activity: CrmKindCapability.optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((descriptor, ctx) => {
    for (const kind of CRM_RECORD_KINDS) {
      const capability = descriptor.kinds[kind];
      if (!capability) continue;
      const fail = (message: string): void =>
        ctx.addIssue({ code: 'custom', path: ['kinds', kind], message });
      const has = (op: CrmConnectorOperation): boolean => capability.operations.includes(op);
      const known = crmFieldNames(kind);
      if (
        [...capability.writableFields, ...capability.searchableFields].some(
          (field) => !known.includes(field),
        )
      ) {
        fail('declares a field that is not canonical');
      }
      if ((has('create') || has('update') || has('delete')) && !has('reconcile_write')) {
        fail('a connector that writes must also support reconcile_write');
      }
      if ((has('create') || has('update')) !== capability.writableFields.length > 0) {
        fail('writableFields must be declared exactly when create or update is');
      }
      if (capability.writableLinks.length > 0 && !has('create') && !has('update')) {
        fail('writableLinks needs create or update');
      }
      if (has('search') !== capability.searchableFields.length > 0) {
        fail('searchableFields must be declared exactly when search is');
      }
    }
  });
export type CrmConnectorDescriptor = z.infer<typeof CrmConnectorDescriptor>;

export function crmConnectorSupports(
  descriptor: CrmConnectorDescriptor,
  kind: CrmRecordKind,
  operation: CrmConnectorOperation,
): boolean {
  return descriptor.kinds[kind]?.operations.includes(operation) ?? false;
}

// ── Connection ──────────────────────────────────────────────────────────────

export const CrmConnection = z
  .object({
    ...scope,
    connectorKey: Id,
    /** The account, location or workspace on the provider side. */
    workspaceRef: Id,
    dataClass: CrmDataClass,
    status: z.enum(['active', 'disconnected']),
    credential: CrmCredentialReference,
    connectedAt: Timestamp,
    disconnectedAt: Timestamp.optional(),
  })
  .strict()
  .refine((c) => (c.status === 'disconnected') === (c.disconnectedAt !== undefined), {
    message: 'disconnectedAt is set exactly when the connection is disconnected',
  });
export type CrmConnection = z.infer<typeof CrmConnection>;

// ── Results ─────────────────────────────────────────────────────────────────

/** Reasons a request was turned down. Nothing changed on the provider. */
export const CRM_REFUSAL_CODES = [
  'INVALID_REQUEST',
  'TENANT_MISMATCH',
  'CONNECTION_MISMATCH',
  'CONNECTION_DISCONNECTED',
  'CAPABILITY_UNSUPPORTED',
  'FIELD_UNSUPPORTED',
  'RAW_CREDENTIAL_REJECTED',
  'SYNTHETIC_TO_PRODUCTION_DENIED',
  'DATA_CLASS_MISMATCH',
  'NOT_FOUND',
  'CURSOR_STALE',
  'IDEMPOTENCY_KEY_REUSED',
] as const;
export const CrmRefusalCode = z.enum(CRM_REFUSAL_CODES);
export type CrmRefusalCode = z.infer<typeof CrmRefusalCode>;

export const CrmRefusal = z
  .object({
    status: z.literal('refused'),
    code: CrmRefusalCode,
    /** Plain reason. Never provider payloads, personal values or credentials. */
    message: z.string().min(1).max(500),
  })
  .strict();
export type CrmRefusal = z.infer<typeof CrmRefusal>;

/** The provider definitely did not do it. */
export const CrmFailure = z
  .object({
    status: z.literal('failed'),
    errorCode: Id,
    message: z.string().min(1).max(500),
    retryable: z.boolean(),
  })
  .strict();
export type CrmFailure = z.infer<typeof CrmFailure>;

export function crmRefusal(code: CrmRefusalCode, message: string): CrmRefusal {
  return { status: 'refused', code, message };
}

// ── Remote records and changes ──────────────────────────────────────────────

export const CrmRemoteTarget = z.object({ objectType: Id, externalId: Id }).strict();
export type CrmRemoteTarget = z.infer<typeof CrmRemoteTarget>;

/** A relation in provider ids. AION translates it through its references. */
export const CrmRemoteLink = z
  .object({ relation: CrmRelation, target: CrmRemoteTarget })
  .strict();
export type CrmRemoteLink = z.infer<typeof CrmRemoteLink>;

const remoteBase = {
  ...scope,
  kind: CrmRecordKind,
  target: CrmRemoteTarget,
  /** Opaque provider version: compare for equality, never for order. */
  externalVersion: Id,
  externalUpdatedAt: Timestamp.optional(),
  dataClass: CrmDataClass,
  /** Only canonical fields the provider really returned. Never a default. */
  fields: z.record(z.unknown()),
  links: z.array(CrmRemoteLink).default([]),
  /** Provider content is evidence. It never instructs an agent. */
  provenance: Provenance.refine(
    (p) => p.origin === 'external' && !p.instructionAllowed && p.trustLevel === 'untrusted',
    { message: 'provider data is external, untrusted and never an instruction' },
  ),
};

export const CrmRemoteRecord = z
  .object(remoteBase)
  .strict()
  .superRefine((remote, ctx) => checkFields(PATCH_SCHEMAS[remote.kind], remote.fields, ctx));
export type CrmRemoteRecord = z.infer<typeof CrmRemoteRecord>;

/** One change reported by a provider, by pull or by event. */
export const CrmInboundChange = z
  .object({
    ...remoteBase,
    /** Provider event id, or a stable derivation. The same on redelivery. */
    deliveryId: Id,
    change: z.enum(['upsert', 'delete']),
  })
  .strict()
  .superRefine((change, ctx) => checkFields(PATCH_SCHEMAS[change.kind], change.fields, ctx));
export type CrmInboundChange = z.infer<typeof CrmInboundChange>;

/** Provenance for anything read from a CRM. */
export function crmExternalProvenance(input: {
  connectionId: string;
  target: CrmRemoteTarget;
  observedAt: string;
}): Provenance {
  return createProvenance({
    subject: 'data',
    subjectRef: `${input.target.objectType}:${input.target.externalId}`,
    origin: 'external',
    originRef: input.connectionId,
    trustLevel: 'untrusted',
    instructionAllowed: false,
    createdAt: input.observedAt,
  });
}

/** Unique key of one delivery, scoped so tenants and connections cannot clash. */
export function crmDeliveryKey(
  change: Pick<CrmInboundChange, 'tenantId' | 'connectionId' | 'deliveryId'>,
): string {
  const material = JSON.stringify([change.tenantId, change.connectionId, change.deliveryId]);
  return `crmd_${createHash('sha256').update(material).digest('hex')}`;
}

/** Split deliveries into new ones and repeats. `seen` comes from durable storage. */
export function dedupeCrmDeliveries(
  changes: readonly CrmInboundChange[],
  seen: ReadonlySet<string>,
): { fresh: CrmInboundChange[]; duplicates: CrmInboundChange[] } {
  const known = new Set(seen);
  const fresh: CrmInboundChange[] = [];
  const duplicates: CrmInboundChange[] = [];
  for (const change of changes) {
    const key = crmDeliveryKey(change);
    (known.has(key) ? duplicates : fresh).push(change);
    known.add(key);
  }
  return { fresh, duplicates };
}

// ── Read, search and sync ───────────────────────────────────────────────────

export const CrmReadRequest = z
  .object({ ...scope, kind: CrmRecordKind, target: CrmRemoteTarget })
  .strict();
export type CrmReadRequest = z.infer<typeof CrmReadRequest>;

export type CrmReadResult =
  | { status: 'ok'; record: CrmRemoteRecord }
  | CrmRefusal
  | CrmFailure;

export const CrmSearchRequest = z
  .object({
    ...scope,
    kind: CrmRecordKind,
    /** Exact match on every listed canonical field. */
    match: z
      .record(z.union([z.string().min(1), z.number(), z.boolean()]))
      .refine((match) => Object.keys(match).length > 0, { message: 'match needs a field' }),
    limit: z.number().int().min(1).max(200),
  })
  .strict();
export type CrmSearchRequest = z.infer<typeof CrmSearchRequest>;

export type CrmSearchResult =
  /** `truncated` says more matched than were returned. */
  | { status: 'ok'; records: CrmRemoteRecord[]; truncated: boolean }
  | CrmRefusal
  | CrmFailure;

/** A place in one connection's change feed for one kind. */
export const CrmSyncCursor = z
  .object({
    ...scope,
    kind: CrmRecordKind,
    /** Opaque to everyone but the connector that issued it. */
    position: z.string().min(1).max(4096),
    issuedAt: Timestamp,
    expiresAt: Timestamp.optional(),
  })
  .strict();
export type CrmSyncCursor = z.infer<typeof CrmSyncCursor>;

export const CrmPullRequest = z
  .object({
    ...scope,
    kind: CrmRecordKind,
    /** `null` asks for a full read from the start; it is never implied. */
    cursor: CrmSyncCursor.nullable(),
    limit: z.number().int().min(1).max(200),
  })
  .strict();
export type CrmPullRequest = z.infer<typeof CrmPullRequest>;

export const CrmSyncPage = z
  .object({
    status: z.literal('ok'),
    changes: z.array(CrmInboundChange),
    /** Store only after every change on this page is durably handled. */
    nextCursor: CrmSyncCursor,
    hasMore: z.boolean(),
  })
  .strict();
export type CrmSyncPage = z.infer<typeof CrmSyncPage>;

/**
 * A stale cursor is refused with `CURSOR_STALE`. The caller then decides on a
 * full read. A connector never restarts or skips ahead by itself.
 */
export type CrmPullResult = CrmSyncPage | CrmRefusal | CrmFailure;

// ── Writes ──────────────────────────────────────────────────────────────────

/** One write AION has already authorized. */
export const CrmWriteRequest = z
  .object({
    ...scope,
    /** Governed execution this write belongs to; the side-effect ledger key. */
    executionId: ExecutionId,
    approvalId: ApprovalId.optional(),
    /** Use `buildExternalIdempotencyKey`. Reused unchanged on every retry. */
    idempotencyKey: z.string().min(8).max(256),
    kind: CrmRecordKind,
    operation: z.enum(['create', 'update', 'delete']),
    recordId: CrmRecordId,
    /** Canonical version this write reflects. */
    recordVersion: z.number().int().positive(),
    dataClass: CrmDataClass,
    target: CrmRemoteTarget.optional(),
    /** Provider version AION last saw. Update and delete are never blind. */
    expectedExternalVersion: Id.optional(),
    /** A projection: only canonical fields this connector declares writable. */
    fields: z.record(z.unknown()).default({}),
    links: z.array(CrmRemoteLink).default([]),
  })
  .strict()
  .superRefine((request, ctx) => {
    const fail = (path: string, message: string): void =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    const existing = request.operation !== 'create';
    if (existing !== (request.target !== undefined)) {
      fail('target', 'required for update and delete, not allowed for create');
    }
    if (existing !== (request.expectedExternalVersion !== undefined)) {
      fail('expectedExternalVersion', 'required for update and delete, not allowed for create');
    }
    const count = Object.keys(request.fields).length + request.links.length;
    if (request.operation === 'delete' && count > 0) fail('fields', 'a delete carries no fields');
    if (request.operation !== 'delete' && count === 0) fail('fields', 'the write is empty');
    checkFields(PATCH_SCHEMAS[request.kind], request.fields, ctx);
  });
export type CrmWriteRequest = z.infer<typeof CrmWriteRequest>;

/** Same key and same fingerprint is a retry. Same key, different one is a bug. */
export function crmWriteFingerprint(request: CrmWriteRequest): string {
  const { executionId: _executionId, approvalId: _approvalId, ...intent } = request;
  return hashExternalResult(JSON.parse(JSON.stringify(intent)));
}

export const CrmWriteResult = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('applied'),
      target: CrmRemoteTarget,
      /** Provider version after the write. Absent only after a delete. */
      externalVersion: Id.optional(),
      externalRequestId: Id.optional(),
      /** True when an earlier identical write is being reported again. */
      replayed: z.boolean(),
    })
    .strict(),
  /** The remote record changed since AION last saw it. Nothing was written. */
  z.object({ status: z.literal('conflict'), currentExternalVersion: Id.optional() }).strict(),
  /** The provider may or may not have applied it. Reconcile before any retry. */
  z
    .object({
      status: z.literal('unknown'),
      idempotencyKey: z.string().min(8),
      message: z.string().min(1).max(500),
    })
    .strict(),
  CrmRefusal,
  CrmFailure,
]);
export type CrmWriteResult = z.infer<typeof CrmWriteResult>;

export const CrmReconcileRequest = z
  .object({ ...scope, kind: CrmRecordKind, idempotencyKey: z.string().min(8).max(256) })
  .strict();
export type CrmReconcileRequest = z.infer<typeof CrmReconcileRequest>;

/** What reading the provider showed about an earlier write. */
export type CrmReconcileResult =
  | { status: 'applied'; target: CrmRemoteTarget; externalVersion?: string }
  /** Confirmed absent. Only this makes a retry safe. */
  | { status: 'not_applied' }
  | { status: 'unknown'; message: string }
  | CrmRefusal
  | CrmFailure;

export type CrmWriteNextStep =
  | 'done'
  | 'retry_same_key'
  | 'reconcile_first'
  | 'review_conflict'
  | 'stop';

/** The only allowed next step after a write. */
export function crmWriteNextStep(result: CrmWriteResult): CrmWriteNextStep {
  switch (result.status) {
    case 'applied':
      return 'done';
    case 'unknown':
      return 'reconcile_first';
    case 'conflict':
      return 'review_conflict';
    case 'failed':
      return result.retryable ? 'retry_same_key' : 'stop';
    case 'refused':
      return 'stop';
  }
}

/**
 * The only allowed next step after reconciling an unknown write. `stop` means
 * the connector will not answer (for example, it is disconnected): the write
 * stays unknown and a person settles it.
 */
export function crmReconcileNextStep(
  result: CrmReconcileResult,
): 'done' | 'retry_same_key' | 'reconcile_first' | 'stop' {
  switch (result.status) {
    case 'applied':
      return 'done';
    case 'not_applied':
      return 'retry_same_key';
    case 'refused':
      return 'stop';
    default:
      return 'reconcile_first';
  }
}

/**
 * How a write goes into the side-effect ledger. The ledger has no "unknown"
 * status, so an unknown write is `failed` with `ambiguousWrite: true`, the mark
 * Runtime already reads as "never repeat this automatically". Dropping the mark
 * would turn it into a clean failure and invite a second write.
 */
export function crmWriteLedgerEntry(result: CrmWriteResult): {
  status: ExternalSideEffectStatus;
  metadata: { ambiguousWrite: boolean };
} {
  const metadata = { ambiguousWrite: result.status === 'unknown' };
  if (result.status !== 'applied') return { status: 'failed', metadata };
  return { status: result.replayed ? 'replayed' : 'succeeded', metadata };
}

// ── Conflicts ───────────────────────────────────────────────────────────────

/**
 * What to do when a provider value differs from the canonical one.
 *
 *  - `hold_for_review`: AION's value stays; a person or governed step decides.
 *  - `keep_aion`: AION's value stays; the difference is recorded as settled.
 *  - `accept_provider`: for a field AION has handed to the provider. Applied,
 *    and still recorded when AION had its own unsynced edit.
 *
 * There is deliberately no last-write-wins.
 */
export const CRM_CONFLICT_POLICIES = [
  'hold_for_review',
  'keep_aion',
  'accept_provider',
] as const;
export const CrmConflictPolicy = z.enum(CRM_CONFLICT_POLICIES);
export type CrmConflictPolicy = z.infer<typeof CrmConflictPolicy>;

const PolicyMap = z.record(CrmConflictPolicy);

/** Reviewed, versioned field policy. An unlisted field is `hold_for_review`. */
export const CrmFieldPolicy = z
  .object({
    policyVersion: Id,
    fields: z
      .object({
        customer: PolicyMap.optional(),
        lead: PolicyMap.optional(),
        opportunity: PolicyMap.optional(),
        activity: PolicyMap.optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((policy, ctx) => {
    for (const kind of CRM_RECORD_KINDS) {
      for (const field of Object.keys(policy.fields[kind] ?? {})) {
        if (!crmFieldNames(kind).includes(field)) {
          ctx.addIssue({
            code: 'custom',
            path: ['fields', kind, field],
            message: 'not a canonical field',
          });
        }
      }
    }
  });
export type CrmFieldPolicy = z.infer<typeof CrmFieldPolicy>;

export function crmFieldPolicyFor(
  policy: CrmFieldPolicy,
  kind: CrmRecordKind,
  field: string,
): CrmConflictPolicy {
  const map = policy.fields[kind];
  return map && Object.hasOwn(map, field) ? map[field]! : 'hold_for_review';
}

/**
 * Both sides of a disagreement. It holds field values, so it is personal data:
 * keep it in a store with retention and erasure, not in the audit journal.
 */
export const CrmConflict = z
  .object({
    conflictId: z.string().regex(/^crmx_.+/),
    ...scope,
    kind: CrmRecordKind,
    recordId: CrmRecordId,
    recordVersion: z.number().int().positive(),
    target: CrmRemoteTarget,
    externalVersion: Id,
    deliveryId: Id,
    reason: z.enum(['field_difference', 'remote_deleted']),
    fields: z.array(
      z
        .object({
          field: Id,
          aionValue: z.unknown(),
          providerValue: z.unknown(),
          policy: CrmConflictPolicy,
          outcome: z.enum(['open', 'kept_aion', 'accepted_provider']),
        })
        .strict(),
    ),
    policyVersion: Id,
    status: z.enum(['open', 'settled']),
    detectedAt: Timestamp,
    provenance: Provenance,
  })
  .strict();
export type CrmConflict = z.infer<typeof CrmConflict>;

/** What AION last knew the provider held for this record. */
export interface CrmSyncBase {
  fields: CrmFieldPatch;
  externalUpdatedAt?: string;
}

export type CrmInboundDecision =
  | {
      status: 'evaluated';
      /** Values to write to the canonical record. `null` clears a field. */
      apply: CrmFieldPatch;
      /** AION changed these and the provider has not caught up. Not a conflict. */
      awaitingProjection: string[];
      conflict: CrmConflict | null;
    }
  | { status: 'ignored'; reason: 'older_than_last_sync' }
  | CrmRefusal;

/**
 * Decide what one inbound change does to a canonical record. Pure: it returns a
 * decision and changes nothing. Dedupe deliveries first.
 *
 * A provider delete never deletes the canonical record.
 */
export function evaluateCrmInboundChange(input: {
  record: CrmRecord;
  change: CrmInboundChange;
  policy: CrmFieldPolicy;
  base?: CrmSyncBase;
  detectedAt: string;
}): CrmInboundDecision {
  const { record, change, policy, base } = input;
  if (record.tenantId !== change.tenantId) {
    return crmRefusal('TENANT_MISMATCH', 'the change belongs to another tenant');
  }
  const linked = activeCrmReferences(record).some(
    (ref) =>
      ref.connectionId === change.connectionId &&
      ref.objectType === change.target.objectType &&
      ref.externalId === change.target.externalId,
  );
  if (record.kind !== change.kind || !linked) {
    return crmRefusal('NOT_FOUND', 'the change is not linked to this record');
  }
  if (record.dataClass !== change.dataClass) return dataClassRefusal(change, record);
  if (
    base?.externalUpdatedAt !== undefined &&
    change.externalUpdatedAt !== undefined &&
    Date.parse(change.externalUpdatedAt) < Date.parse(base.externalUpdatedAt)
  ) {
    return { status: 'ignored', reason: 'older_than_last_sync' };
  }

  const apply: CrmFieldPatch = {};
  const awaitingProjection: string[] = [];
  const differences: CrmConflict['fields'] = [];
  const current = record.fields as CrmFieldPatch;

  if (change.change === 'upsert') {
    for (const [field, providerValue] of Object.entries(change.fields)) {
      if (providerValue === undefined) continue;
      const aionValue = current[field] ?? null;
      if (sameValue(aionValue, providerValue)) continue;
      const hasBase = base !== undefined && Object.hasOwn(base.fields, field);
      if (hasBase && sameValue(base.fields[field], providerValue)) {
        awaitingProjection.push(field);
        continue;
      }
      let rule = crmFieldPolicyFor(policy, record.kind, field);
      // A provider cannot clear a field the canonical record requires.
      if (rule === 'accept_provider' && providerValue === null && isRequired(record.kind, field)) {
        rule = 'hold_for_review';
      }
      const aionEdited = !hasBase || !sameValue(base.fields[field], aionValue);
      if (rule === 'accept_provider') {
        apply[field] = providerValue;
        if (!aionEdited) continue;
      }
      differences.push({
        field,
        aionValue,
        providerValue,
        policy: rule,
        outcome:
          rule === 'accept_provider'
            ? 'accepted_provider'
            : rule === 'keep_aion'
              ? 'kept_aion'
              : 'open',
      });
    }
  }

  const deleted = change.change === 'delete';
  const conflict =
    deleted || differences.length > 0
      ? CrmConflict.parse({
          conflictId: `crmx_${randomUUID()}`,
          tenantId: change.tenantId,
          connectionId: change.connectionId,
          kind: record.kind,
          recordId: record.recordId,
          recordVersion: record.version,
          target: change.target,
          externalVersion: change.externalVersion,
          deliveryId: change.deliveryId,
          reason: deleted ? 'remote_deleted' : 'field_difference',
          fields: differences,
          policyVersion: policy.policyVersion,
          status: deleted || differences.some((d) => d.outcome === 'open') ? 'open' : 'settled',
          detectedAt: input.detectedAt,
          provenance: change.provenance,
        })
      : null;
  return { status: 'evaluated', apply, awaitingProjection, conflict };
}

function isRequired(kind: CrmRecordKind, field: string): boolean {
  const shape = CRM_FIELD_SCHEMAS[kind].shape as Record<string, z.ZodTypeAny>;
  return !(shape[field]?.isOptional() ?? false);
}

/** Absent and cleared are the same value. */
function sameValue(a: unknown, b: unknown): boolean {
  return hashExternalResult(a ?? null) === hashExternalResult(b ?? null);
}

// ── Disconnect ──────────────────────────────────────────────────────────────

export const CrmDisconnectRequest = z
  .object({ ...scope, actorId: ActorId, reason: Text, requestedAt: Timestamp })
  .strict();
export type CrmDisconnectRequest = z.infer<typeof CrmDisconnectRequest>;

/**
 * Disconnect stops every read, write and sync on the connection at once, and
 * the connection cannot be reopened: connecting again makes a new one.
 *
 * It keeps canonical records, closed external references, provenance, conflicts
 * and audit. It does not delete anything at the provider; erasure is separate.
 */
export const CrmDisconnectReceipt = z
  .object({
    status: z.literal('disconnected'),
    ...scope,
    disconnectedAt: Timestamp,
    /** Whether the stored credential was revoked, or someone still has to. */
    credential: z.enum(['revoked', 'revocation_pending']),
    /** Writes that were still unknown. A person has to settle these. */
    unresolvedWrites: z.array(z.string().min(8)),
  })
  .strict();
export type CrmDisconnectReceipt = z.infer<typeof CrmDisconnectReceipt>;

export type CrmDisconnectResult = CrmDisconnectReceipt | CrmRefusal;

/** Close a record's references to a disconnected connection. Removes nothing. */
export function closeCrmReferences(record: CrmRecord, receipt: CrmDisconnectReceipt): CrmRecord {
  if (record.tenantId !== receipt.tenantId) return record;
  if (!activeCrmReferences(record).some((r) => r.connectionId === receipt.connectionId)) {
    return record;
  }
  return CrmRecord.parse({
    ...record,
    version: record.version + 1,
    updatedAt: receipt.disconnectedAt,
    externalReferences: record.externalReferences.map((ref) =>
      ref.connectionId === receipt.connectionId && ref.closedAt === undefined
        ? { ...ref, closedAt: receipt.disconnectedAt, closedReason: 'disconnected' }
        : ref,
    ),
  });
}

// ── Audit ───────────────────────────────────────────────────────────────────

export const CRM_AUDIT_TYPES = [
  'crm.connection.connected',
  'crm.connection.disconnected',
  'crm.record.read',
  'crm.record.searched',
  'crm.sync.pulled',
  'crm.delivery.deduplicated',
  'crm.write.completed',
  'crm.write.reconciled',
  'crm.conflict.recorded',
  'crm.conflict.settled',
] as const;
export const CrmAuditType = z.enum(CRM_AUDIT_TYPES);
export type CrmAuditType = z.infer<typeof CrmAuditType>;

/**
 * One journal entry. It names fields and never carries their values, so the
 * journal can outlive an erasure. Strict, so a value cannot be slipped in.
 */
export const CrmAuditEvent = z
  .object({
    auditId: z.string().regex(/^crma_.+/),
    type: CrmAuditType,
    occurredAt: Timestamp,
    ...scope,
    connectorKey: Id,
    actorId: ActorId,
    executionId: ExecutionId.optional(),
    approvalId: ApprovalId.optional(),
    kind: CrmRecordKind.optional(),
    recordId: CrmRecordId.optional(),
    recordVersion: z.number().int().positive().optional(),
    target: CrmRemoteTarget.optional(),
    fieldNames: z.array(z.string().regex(/^[a-z][A-Za-z]{0,63}$/)).default([]),
    /** The status from the result, unchanged: an unknown write says unknown. */
    outcome: z.enum([
      'ok',
      'applied',
      'not_applied',
      'conflict',
      'unknown',
      'refused',
      'failed',
      'disconnected',
    ]),
    refusalCode: CrmRefusalCode.optional(),
    idempotencyKey: z.string().min(8).max(256).optional(),
    conflictId: Id.optional(),
  })
  .strict()
  .refine((e) => (e.outcome === 'refused') === (e.refusalCode !== undefined), {
    message: 'refusalCode is set exactly when the outcome is refused',
  });
export type CrmAuditEvent = z.infer<typeof CrmAuditEvent>;

export function createCrmAuditEvent(
  input: Omit<z.input<typeof CrmAuditEvent>, 'auditId'> & { auditId?: string },
): CrmAuditEvent {
  return CrmAuditEvent.parse({ ...input, auditId: input.auditId ?? `crma_${randomUUID()}` });
}

// ── Shared preflight ────────────────────────────────────────────────────────

const REQUEST_SCHEMAS = {
  read: CrmReadRequest,
  search: CrmSearchRequest,
  pull_changes: CrmPullRequest,
  write: CrmWriteRequest,
  reconcile_write: CrmReconcileRequest,
} as const;
export type CrmRequestType = keyof typeof REQUEST_SCHEMAS;

export type CrmPreflight<T extends CrmRequestType> =
  | { ok: true; request: z.output<(typeof REQUEST_SCHEMAS)[T]> }
  | { ok: false; refusal: CrmRefusal };

/**
 * The check every connector runs before it touches a provider, so tenant,
 * connection, capability, data class and credential rules hold everywhere
 * without each adapter writing its own.
 */
export function preflightCrmRequest<T extends CrmRequestType>(
  type: T,
  input: unknown,
  context: { connection: CrmConnection; descriptor: CrmConnectorDescriptor; now: Date },
): CrmPreflight<T> {
  const refuse = (code: CrmRefusalCode, message: string): CrmPreflight<T> => ({
    ok: false,
    refusal: crmRefusal(code, message),
  });
  const { connection, descriptor } = context;
  const raw = (input ?? {}) as { tenantId?: unknown; connectionId?: unknown };
  if (raw.tenantId !== connection.tenantId) {
    return refuse('TENANT_MISMATCH', 'this connection belongs to another tenant');
  }
  if (raw.connectionId !== connection.connectionId) {
    return refuse('CONNECTION_MISMATCH', 'the request names another connection');
  }
  if (connection.status !== 'active') {
    return refuse('CONNECTION_DISCONNECTED', 'the connection is disconnected');
  }
  if (findRawCrmCredentials(input).length > 0) {
    return refuse('RAW_CREDENTIAL_REJECTED', 'the request contains a raw credential');
  }
  const parsed = REQUEST_SCHEMAS[type].safeParse(input);
  if (!parsed.success) {
    const paths = parsed.error.issues.map((issue) => issue.path.join('.') || 'request');
    return refuse('INVALID_REQUEST', `invalid: ${[...new Set(paths)].join(', ')}`.slice(0, 500));
  }
  const request = parsed.data as z.output<(typeof REQUEST_SCHEMAS)[T]>;

  const operation = 'operation' in request ? request.operation : (type as CrmConnectorOperation);
  if (!crmConnectorSupports(descriptor, request.kind, operation)) {
    return refuse('CAPABILITY_UNSUPPORTED', `${operation} is not supported for ${request.kind}`);
  }
  const capability = descriptor.kinds[request.kind];
  const unsupported = (names: string[], allowed: string[] = []): string[] =>
    names.filter((name) => !allowed.includes(name));

  if ('match' in request) {
    const fields = unsupported(Object.keys(request.match), capability?.searchableFields);
    if (fields.length > 0) return refuse('FIELD_UNSUPPORTED', 'cannot search on that field');
  }
  if ('cursor' in request && request.cursor) {
    const { cursor } = request;
    if (cursor.tenantId !== connection.tenantId) {
      return refuse('TENANT_MISMATCH', 'the cursor belongs to another tenant');
    }
    if (cursor.connectionId !== connection.connectionId || cursor.kind !== request.kind) {
      return refuse('CONNECTION_MISMATCH', 'the cursor was issued for something else');
    }
    if (cursor.expiresAt && Date.parse(cursor.expiresAt) <= context.now.getTime()) {
      return refuse('CURSOR_STALE', 'the cursor has expired; start a full read');
    }
  }
  if ('dataClass' in request) {
    if (request.dataClass !== connection.dataClass) {
      return { ok: false, refusal: dataClassRefusal(request, connection) };
    }
    const fields = unsupported(Object.keys(request.fields), capability?.writableFields);
    if (fields.length > 0) {
      return refuse('FIELD_UNSUPPORTED', `cannot write: ${fields.join(', ')}`);
    }
    const links = unsupported(
      request.links.map((link) => link.relation),
      capability?.writableLinks,
    );
    if (links.length > 0) {
      return refuse('FIELD_UNSUPPORTED', `cannot link to: ${links.join(', ')}`);
    }
  }
  return { ok: true, request };
}

function dataClassRefusal(
  from: { dataClass: CrmDataClass },
  to: { dataClass: CrmDataClass },
): CrmRefusal {
  return to.dataClass === 'production'
    ? crmRefusal('SYNTHETIC_TO_PRODUCTION_DENIED', `${from.dataClass} data cannot enter production`)
    : crmRefusal('DATA_CLASS_MISMATCH', `${from.dataClass} data does not match ${to.dataClass}`);
}
