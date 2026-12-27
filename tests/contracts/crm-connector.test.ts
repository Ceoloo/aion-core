import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  activeCrmReferences,
  closeCrmReferences,
  CrmAuditEvent,
  CrmConnection,
  CrmConnectorDescriptor,
  CrmCredentialReference,
  CrmFieldPolicy,
  CrmInboundChange,
  CrmRecord,
  CrmWriteRequest,
  createCrmAuditEvent,
  createProvenance,
  crmExternalProvenance,
  crmReconcileNextStep,
  crmWriteLedgerEntry,
  crmWriteNextStep,
  dedupeCrmDeliveries,
  evaluateCrmInboundChange,
  findRawCrmCredentials,
  newActorId,
  preflightCrmRequest,
  type CrmSyncBase,
  type CrmWriteResult,
} from '../../src/index.js';

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-02T00:00:00.000Z';
const CONNECTION = 'crmc_a';
const TARGET = { objectType: 'person', externalId: 'ext-1' };

function customer(overrides: Record<string, unknown> = {}): CrmRecord {
  return CrmRecord.parse({
    schemaVersion: '1',
    kind: 'customer',
    recordId: 'cus_1',
    tenantId: 'tenant-a',
    version: 3,
    dataClass: 'synthetic',
    provenance: createProvenance({ subject: 'data', origin: 'operator', trustLevel: 'declared' }),
    createdAt: T0,
    updatedAt: T0,
    fields: {
      displayName: 'Synthetic One',
      partyType: 'person',
      email: 'aion@example.invalid',
      phone: '+15550100',
    },
    externalReferences: [reference()],
    ...overrides,
  });
}

function reference(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: 'tenant-a',
    connectionId: CONNECTION,
    connectorKey: 'example',
    workspaceRef: 'workspace-a',
    ...TARGET,
    linkedAt: T0,
    provenance: crmExternalProvenance({ connectionId: CONNECTION, target: TARGET, observedAt: T0 }),
    ...overrides,
  };
}

function inbound(
  fields: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): CrmInboundChange {
  return CrmInboundChange.parse({
    tenantId: 'tenant-a',
    connectionId: CONNECTION,
    kind: 'customer',
    target: TARGET,
    externalVersion: 'v2',
    externalUpdatedAt: T1,
    dataClass: 'synthetic',
    fields,
    deliveryId: 'delivery-1',
    change: 'upsert',
    provenance: crmExternalProvenance({ connectionId: CONNECTION, target: TARGET, observedAt: T1 }),
    ...overrides,
  });
}

const policy = CrmFieldPolicy.parse({
  policyVersion: 'p1',
  fields: { customer: { phone: 'accept_provider', displayName: 'accept_provider', firstName: 'keep_aion' } },
});

function evaluate(change: CrmInboundChange, base?: CrmSyncBase, record = customer()) {
  const decision = evaluateCrmInboundChange({
    record,
    change,
    policy,
    detectedAt: T1,
    ...(base ? { base } : {}),
  });
  if (decision.status !== 'evaluated') throw new Error(`not evaluated: ${decision.status}`);
  return decision;
}

describe('CRM contract vocabulary', () => {
  it('names no CRM product', () => {
    for (const file of ['contracts/crm-connector.ts', 'ports/crm-connector.ts']) {
      const source = readFileSync(new URL(`../../src/${file}`, import.meta.url), 'utf8');
      expect(source).not.toMatch(/twenty|\bghl\b|gohighlevel|hubspot|salesforce|\bespo/i);
    }
  });
});

describe('canonical CRM records', () => {
  it('rejects unknown fields, foreign references and a second active reference', () => {
    const base = customer();
    const bad = [
      { ...base, fields: { ...base.fields, providerScore: 1 } },
      { ...base, tenantId: '' },
      { ...base, externalReferences: [reference({ tenantId: 'tenant-b' })] },
      { ...base, externalReferences: [reference(), reference({ externalId: 'ext-2' })] },
      { ...base, externalReferences: [reference({ closedAt: T1 })] },
    ];
    for (const record of bad) expect(CrmRecord.safeParse(record).success).toBe(false);
    const replaced = reference({ closedAt: T1, closedReason: 'replaced' });
    expect(
      CrmRecord.safeParse({
        ...base,
        externalReferences: [replaced, reference({ externalId: 'ext-2' })],
      }).success,
    ).toBe(true);
  });

  it('requires an activity to belong to something', () => {
    const { fields: _fields, ...base } = customer();
    const activity = { ...base, kind: 'activity', fields: { activityType: 'note', occurredAt: T0 } };
    expect(CrmRecord.safeParse({ ...activity, relations: {} }).success).toBe(false);
    expect(CrmRecord.safeParse({ ...activity, relations: { customerId: 'cus_1' } }).success).toBe(true);
  });

  it('never lets provider content act as an instruction', () => {
    const change = inbound({ phone: '+15550111' });
    const provenance = { ...change.provenance, instructionAllowed: true };
    expect(CrmInboundChange.safeParse({ ...change, provenance }).success).toBe(false);
  });
});

describe('credentials', () => {
  // Assembled at run time: no credential-shaped literal is stored here.
  const body = 'a1B2c3D4e5F6'.repeat(3);
  const secrets = [
    `Bearer ${body}`,
    ['sk', 'live', body].join('_'),
    ['ghp', body].join('_'),
    ['eyJ' + body, body, body].join('.'),
    `https://user:${body}@crm.example.invalid`,
  ];

  it('accepts a reference and rejects a raw secret without echoing it', () => {
    expect(CrmCredentialReference.safeParse({ ref: 'vault:crm/tenant-a/main' }).success).toBe(true);
    for (const ref of [...secrets, body, `vault:${body}`, `vault:crm/${secrets[1]}`, 'main']) {
      const parsed = CrmCredentialReference.safeParse({ ref });
      expect(parsed.success).toBe(false);
      expect(JSON.stringify(parsed.error?.issues)).not.toContain(body);
    }
    const extra = CrmCredentialReference.safeParse({ ref: 'vault:crm/a', value: body });
    expect(extra.success).toBe(false);
  });

  it('finds secrets by shape and by name, and reports paths only', () => {
    for (const secret of secrets) {
      expect(findRawCrmCredentials({ fields: { body: `see ${secret}` } })).toEqual(['$.fields.body']);
    }
    expect(findRawCrmCredentials({ auth: { api_key: 'plain', clientSecret: 'plain' } })).toEqual([
      '$.auth.api_key',
      '$.auth.clientSecret',
    ]);
    expect(findRawCrmCredentials({ [secrets[1]!]: 1 })).toEqual(['$.[redacted]']);
  });

  it('leaves ordinary CRM text alone', () => {
    const text = 'Basic internationalization questions; bearer responsibilities; risk-management-overview-2026';
    expect(findRawCrmCredentials({ fields: { body: text } })).toEqual([]);
  });
});

describe('capabilities', () => {
  const descriptor = (customerCapability: Record<string, unknown>) =>
    CrmConnectorDescriptor.safeParse({
      contractVersion: '1',
      connectorKey: 'example',
      providerVersion: '1',
      versionCheck: 'atomic',
      kinds: { customer: customerCapability },
    });

  it('rejects declarations that cannot be honest', () => {
    const write = { operations: ['create', 'reconcile_write'], writableFields: ['email'] };
    expect(descriptor(write).success).toBe(true);
    expect(descriptor({ ...write, operations: ['create'] }).success).toBe(false);
    expect(descriptor({ ...write, writableFields: [] }).success).toBe(false);
    expect(descriptor({ ...write, writableFields: ['providerScore'] }).success).toBe(false);
    expect(descriptor({ operations: ['search'] }).success).toBe(false);
  });

  it('refuses synthetic data on a production connection, and undeclared links', () => {
    const connection = CrmConnection.parse({
      tenantId: 'tenant-a',
      connectionId: CONNECTION,
      connectorKey: 'example',
      workspaceRef: 'workspace-a',
      dataClass: 'production',
      status: 'active',
      credential: { ref: 'vault:crm/tenant-a/main' },
      connectedAt: T0,
    });
    const parsed = descriptor({
      operations: ['create', 'reconcile_write'],
      writableFields: ['email'],
    });
    const request = {
      tenantId: 'tenant-a',
      connectionId: CONNECTION,
      executionId: 'exe_1',
      idempotencyKey: 'ik_12345678',
      kind: 'customer',
      operation: 'create',
      recordId: 'cus_1',
      recordVersion: 1,
      dataClass: 'synthetic',
      fields: { email: 'a@example.invalid' },
    };
    const check = (input: unknown) => {
      const result = preflightCrmRequest('write', input, {
        connection,
        descriptor: parsed.data!,
        now: new Date(T1),
      });
      return result.ok ? 'ok' : result.refusal.code;
    };
    expect(check(request)).toBe('SYNTHETIC_TO_PRODUCTION_DENIED');
    expect(check({ ...request, dataClass: 'production' })).toBe('ok');
    const links = [{ relation: 'customer', target: TARGET }];
    expect(check({ ...request, dataClass: 'production', links })).toBe('FIELD_UNSUPPORTED');
    expect(check({ ...request, extra: true })).toBe('INVALID_REQUEST');
    expect(check(null)).toBe('TENANT_MISMATCH');

    const cursor = { tenantId: 'tenant-a', connectionId: CONNECTION, kind: 'customer', position: 'x', issuedAt: T0 };
    const pull = (expiresAt: string) =>
      preflightCrmRequest(
        'pull_changes',
        { tenantId: 'tenant-a', connectionId: CONNECTION, kind: 'customer', limit: 1, cursor: { ...cursor, expiresAt } },
        {
          connection,
          descriptor: descriptor({ operations: ['pull_changes'] }).data!,
          now: new Date(T1),
        },
      );
    expect(pull(T1)).toMatchObject({ ok: false, refusal: { code: 'CURSOR_STALE' } });
    expect(pull('2026-01-03T00:00:00.000Z').ok).toBe(true);
  });

  it('does not allow a blind update', () => {
    const update = {
      tenantId: 'tenant-a',
      connectionId: CONNECTION,
      executionId: 'exe_1',
      idempotencyKey: 'ik_12345678',
      kind: 'customer',
      operation: 'update',
      recordId: 'cus_1',
      recordVersion: 1,
      dataClass: 'synthetic',
      target: TARGET,
      fields: { phone: '+15550100' },
    };
    expect(CrmWriteRequest.safeParse(update).success).toBe(false);
    expect(CrmWriteRequest.safeParse({ ...update, expectedExternalVersion: 'v1' }).success).toBe(true);
  });
});

describe('duplicate deliveries', () => {
  it('keeps the first of each delivery, per tenant and connection', () => {
    const first = inbound({ phone: '+15550111' });
    const elsewhere = inbound({ phone: '+15550111' }, { tenantId: 'tenant-b' });
    const { fresh, duplicates } = dedupeCrmDeliveries([first, first, elsewhere], new Set());
    expect(fresh).toEqual([first, elsewhere]);
    expect(duplicates).toEqual([first]);
  });
});

describe('conflicting edits', () => {
  const synced = { phone: '+15550100', email: 'old@example.invalid' };

  it('holds a difference on an AION-owned field and applies nothing', () => {
    const decision = evaluate(inbound({ email: 'crm@example.invalid' }), { fields: synced });
    expect(decision.apply).toEqual({});
    expect(decision.conflict).toMatchObject({
      status: 'open',
      recordVersion: 3,
      fields: [
        {
          field: 'email',
          aionValue: 'aion@example.invalid',
          providerValue: 'crm@example.invalid',
          policy: 'hold_for_review',
          outcome: 'open',
        },
      ],
    });
  });

  it('records keep_aion as settled, without applying', () => {
    const decision = evaluate(inbound({ firstName: 'Crm' }), { fields: {} });
    expect(decision.apply).toEqual({});
    expect(decision.conflict).toMatchObject({ status: 'settled', fields: [{ outcome: 'kept_aion' }] });
  });

  it('applies a provider-owned field, and records it if AION had also edited', () => {
    const change = inbound({ phone: '+15550199' });
    const clean = evaluate(change, { fields: synced });
    expect(clean).toMatchObject({ apply: { phone: '+15550199' }, conflict: null });

    for (const base of [{ fields: { phone: '+15550000' } }, undefined]) {
      const both = evaluate(change, base);
      expect(both.apply).toEqual({ phone: '+15550199' });
      expect(both.conflict).toMatchObject({
        status: 'settled',
        fields: [{ aionValue: '+15550100', outcome: 'accepted_provider' }],
      });
    }
  });

  it('does not treat an unsynced AION edit as a conflict', () => {
    const decision = evaluate(inbound({ email: 'old@example.invalid' }), { fields: synced });
    expect(decision).toMatchObject({ apply: {}, awaitingProjection: ['email'], conflict: null });
  });

  it('never clears a required field or deletes the record', () => {
    const cleared = evaluate(inbound({ displayName: null }), { fields: {} });
    expect(cleared.apply).toEqual({});
    expect(cleared.conflict?.status).toBe('open');

    const deleted = evaluate(inbound({}, { change: 'delete' }));
    expect(deleted.apply).toEqual({});
    expect(deleted.conflict).toMatchObject({ reason: 'remote_deleted', status: 'open' });
  });

  it('refuses another tenant, an unlinked record and a closed reference; ignores old news', () => {
    const run = (change: CrmInboundChange, record = customer(), base?: CrmSyncBase) =>
      evaluateCrmInboundChange({ record, change, policy, detectedAt: T1, ...(base ? { base } : {}) });
    const fields = { phone: '+15550199' };
    expect(run(inbound(fields, { tenantId: 'tenant-b' }))).toMatchObject({ code: 'TENANT_MISMATCH' });
    expect(run(inbound(fields, { connectionId: 'crmc_b' }))).toMatchObject({ code: 'NOT_FOUND' });
    expect(run(inbound(fields, { dataClass: 'test' }))).toMatchObject({ code: 'DATA_CLASS_MISMATCH' });
    const closed = customer({
      externalReferences: [reference({ closedAt: T1, closedReason: 'disconnected' })],
    });
    expect(run(inbound(fields), closed)).toMatchObject({ code: 'NOT_FOUND' });
    expect(
      run(inbound(fields, { externalUpdatedAt: T0 }), customer(), { fields: {}, externalUpdatedAt: T1 }),
    ).toEqual({ status: 'ignored', reason: 'older_than_last_sync' });
  });

  it('has no last-write-wins policy', () => {
    const parsed = CrmFieldPolicy.safeParse({
      policyVersion: 'p',
      fields: { customer: { email: 'last_write_wins' } },
    });
    expect(parsed.success).toBe(false);
  });
});

describe('unknown writes', () => {
  const unknown: CrmWriteResult = { status: 'unknown', idempotencyKey: 'ik_12345678', message: 'lost' };

  it('must be reconciled, and are marked ambiguous in the ledger', () => {
    expect(crmWriteNextStep(unknown)).toBe('reconcile_first');
    expect(crmWriteLedgerEntry(unknown)).toEqual({
      status: 'failed',
      metadata: { ambiguousWrite: true },
    });
    const failed: CrmWriteResult = { status: 'failed', errorCode: 'E', message: 'no', retryable: true };
    expect(crmWriteNextStep(failed)).toBe('retry_same_key');
    expect(crmWriteLedgerEntry(failed).metadata.ambiguousWrite).toBe(false);
  });

  it('may be retried only after a confirmed miss', () => {
    expect(crmReconcileNextStep({ status: 'not_applied' })).toBe('retry_same_key');
    expect(crmReconcileNextStep({ status: 'unknown', message: 'still' })).toBe('reconcile_first');
    expect(
      crmReconcileNextStep({ status: 'failed', errorCode: 'E', message: 'no', retryable: true }),
    ).toBe('reconcile_first');
    expect(
      crmReconcileNextStep({ status: 'refused', code: 'CONNECTION_DISCONNECTED', message: 'off' }),
    ).toBe('stop');
  });
});

describe('disconnect', () => {
  const receipt = {
    status: 'disconnected' as const,
    tenantId: 'tenant-a',
    connectionId: customer().externalReferences[0]!.connectionId,
    disconnectedAt: T1,
    credential: 'revocation_pending' as const,
    unresolvedWrites: [],
  };

  it('closes references but keeps the record, the ids and the provenance', () => {
    const before = customer();
    const after = closeCrmReferences(before, receipt);
    expect(after.fields).toEqual(before.fields);
    expect(after.version).toBe(before.version + 1);
    expect(activeCrmReferences(after)).toEqual([]);
    expect(after.externalReferences[0]).toEqual({
      ...before.externalReferences[0],
      closedAt: T1,
      closedReason: 'disconnected',
    });
    expect(closeCrmReferences(after, receipt)).toBe(after);
  });

  it("does not touch another tenant's record", () => {
    const record = customer();
    expect(closeCrmReferences(record, { ...receipt, tenantId: 'tenant-b' })).toBe(record);
  });
});

describe('audit events', () => {
  const base = {
    type: 'crm.write.completed' as const,
    occurredAt: T0,
    tenantId: 'tenant-a',
    connectionId: CONNECTION,
    connectorKey: 'example',
    actorId: newActorId(),
    fieldNames: ['email'],
    outcome: 'unknown' as const,
  };

  it('names fields and cannot carry their values', () => {
    const event = createCrmAuditEvent(base);
    expect(event).toMatchObject({ outcome: 'unknown', fieldNames: ['email'] });
    expect(CrmAuditEvent.safeParse({ ...event, fields: { email: 'a@example.invalid' } }).success).toBe(false);
    expect(CrmAuditEvent.safeParse({ ...event, fieldNames: ['a@example.invalid'] }).success).toBe(false);
    expect(CrmAuditEvent.safeParse({ ...event, outcome: 'refused' }).success).toBe(false);
    expect(CrmAuditEvent.safeParse({ ...event, tenantId: undefined }).success).toBe(false);
  });
});
