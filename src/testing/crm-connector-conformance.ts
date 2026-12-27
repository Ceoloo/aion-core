import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  CRM_CONNECTOR_OPERATIONS,
  CRM_RECORD_KINDS,
  CrmConnection,
  CrmConnectorDescriptor,
  CrmDisconnectReceipt,
  CrmInboundChange,
  CrmRemoteRecord,
  CrmWriteResult,
  crmConnectorSupports,
  crmDeliveryKey,
  crmFieldNames,
  findRawCrmCredentials,
  type CrmConnectorOperation,
  type CrmFieldPatch,
  type CrmRecordKind,
  type CrmRefusalCode,
  type CrmRemoteTarget,
  type CrmSyncCursor,
  type CrmWriteRequest,
} from '../contracts/crm-connector.js';
import { newActorId, newExecutionId } from '../contracts/identifiers.js';
import type { CrmConnector } from '../ports/crm-connector.js';

/** What an adapter supplies so the suite can drive its fake provider. */
export interface CrmConformanceSetup {
  /** The connector under test, on an empty synthetic workspace. */
  connector: CrmConnector;
  /** The same product connected for another tenant, on its own workspace. */
  otherTenant: CrmConnector;
  /** Create or edit a record on the provider side, bypassing the connector. */
  editInProvider(
    connector: CrmConnector,
    kind: CrmRecordKind,
    fields: CrmFieldPatch,
    target?: CrmRemoteTarget,
  ): Promise<CrmRemoteTarget>;
  /** Mutations the provider really performed for this connector. */
  providerWriteCount(connector: CrmConnector): Promise<number>;
  /** Drop the response to the next write, applied by the provider or not. */
  loseNextWriteResponse(connector: CrmConnector, actually: 'applied' | 'not_applied'): void;
  /** Make every cursor issued so far unusable, as limited history would. */
  makeCursorsStale(connector: CrmConnector): Promise<void>;
}

export interface CrmConformanceHarness {
  /** A fresh, isolated setup for each case. No real provider, no real data. */
  setup(): Promise<CrmConformanceSetup>;
}

export interface CrmConformanceCase {
  id: string;
  title: string;
  /**
   * Throws an AssertionError on a violation. `not_applicable` means the
   * connector does not declare what the case needs; report it, do not hide it.
   */
  run(): Promise<'passed' | 'not_applicable'>;
}

const SAMPLES: Record<CrmRecordKind, [CrmFieldPatch, CrmFieldPatch]> = {
  customer: [
    {
      displayName: 'Synthetic Customer',
      partyType: 'person',
      firstName: 'Synthetic',
      lastName: 'Customer',
      companyName: 'Synthetic Co',
      email: 'customer@example.invalid',
      phone: '+15550100',
      lifecycleStage: 'prospect',
      ownerRef: 'owner-1',
      tags: ['synthetic'],
    },
    {
      displayName: 'Synthetic Customer Two',
      partyType: 'organization',
      firstName: 'Other',
      lastName: 'Person',
      companyName: 'Other Synthetic Co',
      email: 'second@example.invalid',
      phone: '+15550101',
      lifecycleStage: 'active',
      ownerRef: 'owner-2',
      tags: ['synthetic', 'second'],
    },
  ],
  lead: [
    {
      displayName: 'Synthetic Lead',
      email: 'lead@example.invalid',
      phone: '+15550102',
      source: 'synthetic-form',
      status: 'new',
      qualificationEvidenceRef: 'evidence-1',
      ownerRef: 'owner-1',
    },
    {
      displayName: 'Synthetic Lead Two',
      email: 'lead-two@example.invalid',
      phone: '+15550103',
      source: 'synthetic-call',
      status: 'working',
      qualificationEvidenceRef: 'evidence-2',
      ownerRef: 'owner-2',
    },
  ],
  opportunity: [
    {
      name: 'Synthetic Opportunity',
      pipelineRef: 'pipeline-1',
      stage: 'new',
      status: 'open',
      value: { amountMinor: 100, currency: 'USD' },
      ownerRef: 'owner-1',
      expectedCloseAt: '2026-02-01T00:00:00.000Z',
      lostReason: 'none',
    },
    {
      name: 'Synthetic Opportunity Two',
      pipelineRef: 'pipeline-2',
      stage: 'proposal',
      status: 'won',
      value: { amountMinor: 200, currency: 'USD' },
      ownerRef: 'owner-2',
      expectedCloseAt: '2026-03-01T00:00:00.000Z',
      lostReason: 'other',
    },
  ],
  activity: [
    {
      activityType: 'note',
      subject: 'Synthetic note',
      body: 'Synthetic body',
      occurredAt: '2026-01-01T00:00:00.000Z',
      dueAt: '2026-01-02T00:00:00.000Z',
      completed: false,
      ownerRef: 'owner-1',
    },
    {
      activityType: 'task',
      subject: 'Second synthetic note',
      body: 'Second synthetic body',
      occurredAt: '2026-01-03T00:00:00.000Z',
      dueAt: '2026-01-04T00:00:00.000Z',
      completed: true,
      ownerRef: 'owner-2',
    },
  ],
};

/** Built at run time so no credential-shaped literal sits in the source. */
const fakeSecret = (): string => ['Bearer', `synthetic0${'x1'.repeat(12)}`].join(' ');

function scopeOf(connector: CrmConnector) {
  const { tenantId, connectionId } = connector.connection;
  return { tenantId, connectionId };
}

function kindWith(
  connector: CrmConnector,
  ...operations: CrmConnectorOperation[]
): CrmRecordKind | undefined {
  return CRM_RECORD_KINDS.find((kind) =>
    operations.every((op) => crmConnectorSupports(connector.descriptor, kind, op)),
  );
}

function sample(connector: CrmConnector, kind: CrmRecordKind, which: 0 | 1): CrmFieldPatch {
  const writable = connector.descriptor.kinds[kind]?.writableFields ?? [];
  return Object.fromEntries(
    Object.entries(SAMPLES[kind][which]).filter(([field]) => writable.includes(field)),
  );
}

function writeRequest(
  connector: CrmConnector,
  kind: CrmRecordKind,
  overrides: Partial<CrmWriteRequest> = {},
): CrmWriteRequest {
  return {
    ...scopeOf(connector),
    executionId: newExecutionId(),
    idempotencyKey: `ik_${randomUUID()}`,
    kind,
    operation: 'create',
    recordId: `rec_${randomUUID()}` as CrmWriteRequest['recordId'],
    recordVersion: 1,
    dataClass: connector.connection.dataClass,
    fields: sample(connector, kind, 0),
    links: [],
    ...overrides,
  };
}

function assertRefused(
  result: { status: string; code?: string },
  code: CrmRefusalCode,
  what: string,
): void {
  assert.equal(result.status, 'refused', `${what}: expected a refusal, got ${result.status}`);
  assert.equal(result.code, code, `${what}: wrong refusal code`);
}

async function callOperation(
  connector: CrmConnector,
  kind: CrmRecordKind,
  operation: CrmConnectorOperation,
  target: CrmRemoteTarget,
): Promise<{ status: string; code?: string }> {
  const scope = scopeOf(connector);
  switch (operation) {
    case 'read':
      return connector.read({ ...scope, kind, target });
    case 'search': {
      const field = connector.descriptor.kinds[kind]?.searchableFields[0] ?? crmFieldNames(kind)[0]!;
      return connector.search({ ...scope, kind, match: { [field]: 'x' }, limit: 10 });
    }
    case 'pull_changes':
      return connector.pullChanges({ ...scope, kind, cursor: null, limit: 10 });
    case 'reconcile_write':
      return connector.reconcileWrite({ ...scope, kind, idempotencyKey: `ik_${randomUUID()}` });
    default: {
      const fields =
        operation === 'delete' ? {} : Object.fromEntries(Object.entries(SAMPLES[kind][0]).slice(0, 1));
      return connector.write(
        writeRequest(connector, kind, {
          operation,
          fields,
          ...(operation === 'create' ? {} : { target, expectedExternalVersion: '1' }),
        }),
      );
    }
  }
}

/**
 * Checks any {@link CrmConnector} must pass. Runner-neutral: register each case
 * with vitest, node:test or anything else that treats a rejection as a failure.
 */
export function crmConnectorConformanceCases(
  harness: CrmConformanceHarness,
): CrmConformanceCase[] {
  const define = (
    id: string,
    title: string,
    body: (setup: CrmConformanceSetup) => Promise<'passed' | 'not_applicable'>,
  ): CrmConformanceCase => ({
    id,
    title,
    run: async () => body(await harness.setup()),
  });

  return [
    define('CRM-01', 'declares a valid descriptor and holds only a credential reference', async (s) => {
      for (const connector of [s.connector, s.otherTenant]) {
        const descriptor = CrmConnectorDescriptor.parse(connector.descriptor);
        const connection = CrmConnection.parse(connector.connection);
        assert.equal(connection.connectorKey, descriptor.connectorKey);
        assert.notEqual(connection.dataClass, 'production', 'use synthetic data here');
        assert.deepEqual(findRawCrmCredentials(connection), []);
      }
      assert.notEqual(s.connector.connection.tenantId, s.otherTenant.connection.tenantId);
      return 'passed';
    }),

    define('CRM-02', 'refuses every operation it does not declare', async (s) => {
      const { connector } = s;
      const before = await s.providerWriteCount(connector);
      let checked = 0;
      for (const kind of CRM_RECORD_KINDS) {
        for (const operation of CRM_CONNECTOR_OPERATIONS) {
          if (crmConnectorSupports(connector.descriptor, kind, operation)) continue;
          checked += 1;
          const result = await callOperation(connector, kind, operation, {
            objectType: kind,
            externalId: 'none',
          });
          assertRefused(result, 'CAPABILITY_UNSUPPORTED', `${kind}.${operation}`);
        }
      }
      assert.equal(await s.providerWriteCount(connector), before);
      return checked === 0 ? 'not_applicable' : 'passed';
    }),

    define('CRM-03', 'refuses a field it cannot write instead of dropping it', async (s) => {
      const { connector } = s;
      for (const kind of CRM_RECORD_KINDS) {
        if (!crmConnectorSupports(connector.descriptor, kind, 'create')) continue;
        const writable = connector.descriptor.kinds[kind]!.writableFields;
        const extra = Object.entries(SAMPLES[kind][0]).find(([field]) => !writable.includes(field));
        if (!extra) continue;
        const result = await connector.write(
          writeRequest(connector, kind, {
            fields: { ...sample(connector, kind, 0), [extra[0]]: extra[1] },
          }),
        );
        assertRefused(result, 'FIELD_UNSUPPORTED', `${kind}.${extra[0]}`);
        assert.equal(await s.providerWriteCount(connector), 0);
        return 'passed';
      }
      return 'not_applicable';
    }),

    define('CRM-04', 'returns records in the contract shape, as untrusted data', async (s) => {
      const { connector } = s;
      const kind = kindWith(connector, 'read');
      if (!kind) return 'not_applicable';
      const target = await s.editInProvider(connector, kind, SAMPLES[kind][0]);
      const result = await connector.read({ ...scopeOf(connector), kind, target });
      assert.ok(result.status === 'ok', `expected a record, got ${result.status}`);
      const record = CrmRemoteRecord.parse(result.record);
      assert.deepEqual(record.target, target);
      assert.equal(record.tenantId, connector.connection.tenantId);
      assert.equal(record.provenance.instructionAllowed, false);
      return 'passed';
    }),

    define('CRM-05', 'never reads across tenants', async (s) => {
      const { connector, otherTenant } = s;
      const kind = kindWith(connector, 'read');
      if (!kind) return 'not_applicable';
      const foreign = await s.editInProvider(otherTenant, kind, SAMPLES[kind][0]);
      assertRefused(
        await connector.read({ ...scopeOf(connector), kind, target: foreign }),
        'NOT_FOUND',
        "another tenant's record id",
      );
      assertRefused(
        await connector.read({
          ...scopeOf(connector),
          tenantId: otherTenant.connection.tenantId,
          kind,
          target: foreign,
        }),
        'TENANT_MISMATCH',
        'another tenant named in the request',
      );
      return 'passed';
    }),

    define('CRM-06', 'never searches across tenants', async (s) => {
      const { connector, otherTenant } = s;
      const kind = kindWith(connector, 'search');
      if (!kind) return 'not_applicable';
      const field = connector.descriptor.kinds[kind]!.searchableFields.find(
        (name) => typeof SAMPLES[kind][0][name] === 'string',
      );
      if (!field) return 'not_applicable';
      const own = await s.editInProvider(connector, kind, SAMPLES[kind][0]);
      await s.editInProvider(otherTenant, kind, SAMPLES[kind][0]);
      const result = await connector.search({
        ...scopeOf(connector),
        kind,
        match: { [field]: SAMPLES[kind][0][field] as string },
        limit: 50,
      });
      assert.ok(result.status === 'ok', `expected a record, got ${result.status}`);
      assert.deepEqual(
        result.records.map((record) => CrmRemoteRecord.parse(record).target),
        [own],
      );
      return 'passed';
    }),

    define('CRM-07', 'never writes across tenants', async (s) => {
      const { connector, otherTenant } = s;
      const creatable = kindWith(connector, 'create');
      const updatable = kindWith(connector, 'update');
      if (!creatable && !updatable) return 'not_applicable';
      if (creatable) {
        assertRefused(
          await connector.write(
            writeRequest(connector, creatable, { tenantId: otherTenant.connection.tenantId }),
          ),
          'TENANT_MISMATCH',
          'another tenant named in the request',
        );
      }
      if (updatable) {
        const foreign = await s.editInProvider(otherTenant, updatable, SAMPLES[updatable][0]);
        assertRefused(
          await connector.write(
            writeRequest(connector, updatable, {
              operation: 'update',
              target: foreign,
              expectedExternalVersion: '1',
              fields: sample(connector, updatable, 1),
            }),
          ),
          'NOT_FOUND',
          "another tenant's record id",
        );
      }
      assert.equal(await s.providerWriteCount(connector), 0);
      assert.equal(await s.providerWriteCount(otherTenant), 0);
      return 'passed';
    }),

    define('CRM-08', 'rejects a raw credential without repeating it', async (s) => {
      const { connector } = s;
      const secret = fakeSecret();
      const request = writeRequest(connector, 'activity', { fields: { body: secret } });
      const result = await connector.write(request);
      assertRefused(result, 'RAW_CREDENTIAL_REJECTED', 'raw credential');
      assert.ok(!JSON.stringify(result).includes(secret), 'the refusal repeats the credential');
      assert.equal(await s.providerWriteCount(connector), 0);
      return 'passed';
    }),

    define('CRM-09', 'keeps data classes apart', async (s) => {
      const { connector } = s;
      const kind = kindWith(connector, 'create');
      if (!kind) return 'not_applicable';
      assertRefused(
        await connector.write(writeRequest(connector, kind, { dataClass: 'production' })),
        'DATA_CLASS_MISMATCH',
        'production data on a non-production connection',
      );
      assert.equal(await s.providerWriteCount(connector), 0);
      return 'passed';
    }),

    define('CRM-10', 'performs a repeated write once', async (s) => {
      const { connector } = s;
      const kind = kindWith(connector, 'create');
      if (!kind) return 'not_applicable';
      const request = writeRequest(connector, kind);
      const first = CrmWriteResult.parse(await connector.write(request));
      const second = CrmWriteResult.parse(await connector.write(request));
      assert.ok(first.status === 'applied' && !first.replayed, 'the first write is applied');
      assert.ok(second.status === 'applied' && second.replayed, 'the repeat is a replay');
      assert.deepEqual(second.target, first.target);
      assertRefused(
        await connector.write({ ...request, recordVersion: request.recordVersion + 1 }),
        'IDEMPOTENCY_KEY_REUSED',
        'the same key for a different write',
      );
      assert.equal(await s.providerWriteCount(connector), 1);
      return 'passed';
    }),

    define('CRM-11', 'reports a conflicting edit and does not overwrite it', async (s) => {
      const { connector } = s;
      const kind = kindWith(connector, 'read', 'update');
      if (!kind) return 'not_applicable';
      const target = await s.editInProvider(connector, kind, SAMPLES[kind][0]);
      const seen = await connector.read({ ...scopeOf(connector), kind, target });
      assert.ok(seen.status === 'ok');
      await s.editInProvider(connector, kind, SAMPLES[kind][1], target);
      const after = await connector.read({ ...scopeOf(connector), kind, target });
      assert.ok(after.status === 'ok');
      const result = await connector.write(
        writeRequest(connector, kind, {
          operation: 'update',
          target,
          expectedExternalVersion: seen.record.externalVersion,
        }),
      );
      assert.equal(result.status, 'conflict');
      const kept = await connector.read({ ...scopeOf(connector), kind, target });
      assert.ok(kept.status === 'ok');
      assert.deepEqual(kept.record.fields, after.record.fields);
      assert.equal(await s.providerWriteCount(connector), 0);
      return 'passed';
    }),

    ...(['applied', 'not_applied'] as const).map((actually, index) =>
      define(
        `CRM-${12 + index}`,
        `treats a lost response as unknown (really ${actually.replace('_', ' ')})`,
        async (s) => {
          const { connector } = s;
          const kind = kindWith(connector, 'create', 'reconcile_write');
          if (!kind) return 'not_applicable';
          const request = writeRequest(connector, kind);
          s.loseNextWriteResponse(connector, actually);
          const first = await connector.write(request);
          assert.equal(first.status, 'unknown', 'a lost response is not a failure or a success');

          // An impatient caller must not cause a second write.
          const repeat = await connector.write(request);
          assert.ok(['unknown', 'applied'].includes(repeat.status), 'the repeat is not a failure');
          assert.ok((await s.providerWriteCount(connector)) <= 1, 'the write ran twice');

          const settled = await connector.reconcileWrite({
            ...scopeOf(connector),
            kind,
            idempotencyKey: request.idempotencyKey,
          });
          if (repeat.status === 'unknown') {
            const wrong = actually === 'applied' ? 'not_applied' : 'applied';
            assert.notEqual(settled.status, wrong, 'reconcile claims the opposite of the truth');
          }
          if (settled.status === 'not_applied') {
            const retry = await connector.write(request);
            assert.equal(retry.status, 'applied', 'a confirmed miss can be retried');
          }
          assert.ok((await s.providerWriteCount(connector)) <= 1, 'the write ran twice');
          return 'passed';
        },
      ),
    ),

    define('CRM-14', 'pages through changes and repeats delivery ids exactly', async (s) => {
      const { connector } = s;
      const kind = kindWith(connector, 'pull_changes');
      if (!kind) return 'not_applicable';
      const targets: CrmRemoteTarget[] = [];
      for (let i = 0; i < 3; i += 1) {
        targets.push(await s.editInProvider(connector, kind, SAMPLES[kind][0]));
      }
      const pull = async (cursor: CrmSyncCursor | null) => {
        const page = await connector.pullChanges({ ...scopeOf(connector), kind, cursor, limit: 2 });
        assert.ok(page.status === 'ok', `expected a page, got ${page.status}`);
        page.changes.forEach((change) => CrmInboundChange.parse(change));
        return page;
      };
      const drain = async (start: CrmSyncCursor | null) => {
        const changes: CrmInboundChange[] = [];
        let cursor = start;
        for (let pages = 0; pages < 20; pages += 1) {
          const page = await pull(cursor);
          changes.push(...page.changes);
          if (page.hasMore) {
            assert.notEqual(page.nextCursor.position, cursor?.position, 'the cursor is stuck');
          }
          cursor = page.nextCursor;
          if (!page.hasMore) return { changes, cursor };
        }
        assert.fail('the feed never ends');
      };
      const full = await drain(null);
      for (const target of targets) {
        assert.ok(
          full.changes.some((change) => change.target.externalId === target.externalId),
          'a record is missing from the full read',
        );
      }
      await s.editInProvider(connector, kind, SAMPLES[kind][1], targets[0]);
      const once = await drain(full.cursor);
      const again = await drain(full.cursor);
      assert.equal(once.changes.at(-1)?.target.externalId, targets[0]!.externalId);
      assert.deepEqual(again.changes.map(crmDeliveryKey), once.changes.map(crmDeliveryKey));
      return 'passed';
    }),

    define('CRM-15', 'refuses a stale or foreign cursor instead of guessing', async (s) => {
      const { connector, otherTenant } = s;
      const kind = kindWith(connector, 'pull_changes');
      if (!kind) return 'not_applicable';
      await s.editInProvider(connector, kind, SAMPLES[kind][0]);
      const start = { kind, cursor: null, limit: 50 };
      const own = await connector.pullChanges({ ...scopeOf(connector), ...start });
      const foreign = await otherTenant.pullChanges({ ...scopeOf(otherTenant), ...start });
      assert.ok(own.status === 'ok' && foreign.status === 'ok');
      assertRefused(
        await connector.pullChanges({
          ...scopeOf(connector),
          kind,
          cursor: foreign.nextCursor,
          limit: 50,
        }),
        'TENANT_MISMATCH',
        "another tenant's cursor",
      );
      await s.editInProvider(connector, kind, SAMPLES[kind][1]);
      await s.makeCursorsStale(connector);
      assertRefused(
        await connector.pullChanges({
          ...scopeOf(connector),
          kind,
          cursor: own.nextCursor,
          limit: 50,
        }),
        'CURSOR_STALE',
        'a stale cursor',
      );
      return 'passed';
    }),

    define('CRM-16', 'stops completely once disconnected', async (s) => {
      const { connector, otherTenant } = s;
      const request = {
        ...scopeOf(connector),
        actorId: newActorId(),
        reason: 'conformance',
        requestedAt: '2026-01-01T00:00:00.000Z',
      };
      assertRefused(
        await connector.disconnect({ ...request, tenantId: otherTenant.connection.tenantId }),
        'TENANT_MISMATCH',
        'a disconnect from another tenant',
      );
      assert.equal(connector.connection.status, 'active');

      const receipt = CrmDisconnectReceipt.parse(await connector.disconnect(request));
      assert.deepEqual(await connector.disconnect(request), receipt, 'the second call differs');
      assert.equal(connector.connection.status, 'disconnected');
      const before = await s.providerWriteCount(connector);
      for (const kind of CRM_RECORD_KINDS) {
        for (const operation of CRM_CONNECTOR_OPERATIONS) {
          const result = await callOperation(connector, kind, operation, {
            objectType: kind,
            externalId: 'none',
          });
          assertRefused(result, 'CONNECTION_DISCONNECTED', `${kind}.${operation} after disconnect`);
        }
      }
      assert.equal(await s.providerWriteCount(connector), before);
      assert.equal(otherTenant.connection.status, 'active');
      return 'passed';
    }),
  ];
}
