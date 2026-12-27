import { describe, expect, it } from 'vitest';
import * as core from '../../src/index.js';
import {
  CRM_RECORD_KINDS,
  CrmConnectorDescriptor,
  crmFieldNames,
  newCrmConnectionId,
  type CrmConnector,
  type CrmRecordKind,
} from '../../src/index.js';
import {
  crmConnectorConformanceCases,
  InMemoryCrmConnector,
  InMemoryCrmRemote,
  type CrmConformanceHarness,
} from '../../src/testing/index.js';

type Kinds = CrmConnectorDescriptor['kinds'];

const everything: Kinds = Object.fromEntries(
  CRM_RECORD_KINDS.map((kind) => [
    kind,
    {
      operations: [...core.CRM_CONNECTOR_OPERATIONS],
      writableFields: crmFieldNames(kind),
      writableLinks: ['customer', 'lead', 'opportunity'],
      searchableFields: crmFieldNames(kind),
    },
  ]),
) as Kinds;

/** Shaped like a real, limited CRM: no leads, notes are create-only. */
const limited: Kinds = {
  customer: {
    operations: ['read', 'search', 'pull_changes', 'create', 'update', 'reconcile_write'],
    writableFields: ['firstName', 'lastName', 'email', 'phone'],
    writableLinks: [],
    searchableFields: ['email'],
  },
  activity: {
    operations: ['create', 'reconcile_write'],
    writableFields: ['body'],
    writableLinks: ['customer'],
    searchableFields: [],
  },
};

const readOnly: Kinds = {
  customer: { operations: ['read'], writableFields: [], writableLinks: [], searchableFields: [] },
};

/** `sabotage` replaces methods, to prove the suite notices a bad adapter. */
function harness(
  kinds: Kinds,
  sabotage: (connector: InMemoryCrmConnector, remote: InMemoryCrmRemote) => Partial<CrmConnector> = () => ({}),
): CrmConformanceHarness {
  return {
    setup: async () => {
      const remote = new InMemoryCrmRemote();
      const descriptor = CrmConnectorDescriptor.parse({
        contractVersion: '1',
        connectorKey: 'in-memory',
        providerVersion: 'none',
        versionCheck: 'atomic',
        kinds,
      });
      const originals = new Map<CrmConnector, InMemoryCrmConnector>();
      const connect = (tenantId: string): CrmConnector => {
        const original = new InMemoryCrmConnector({
          descriptor,
          remote,
          connection: {
            tenantId,
            connectionId: newCrmConnectionId(),
            connectorKey: 'in-memory',
            workspaceRef: `workspace-${tenantId}`,
            dataClass: 'synthetic',
            status: 'active',
            credential: { ref: `vault:crm/${tenantId}/in-memory` },
            connectedAt: '2026-01-01T00:00:00.000Z',
          },
        });
        const replaced = sabotage(original, remote);
        const connector = new Proxy(original, {
          get(target, name) {
            const own = (replaced as Record<PropertyKey, unknown>)[name];
            const value = own ?? Reflect.get(target, name, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        originals.set(connector, original);
        return connector;
      };
      return {
        connector: connect('tenant-a'),
        otherTenant: connect('tenant-b'),
        editInProvider: async (connector, kind: CrmRecordKind, fields, target) =>
          remote.put(
            connector.connection.workspaceRef,
            kind,
            fields,
            target ? { externalId: target.externalId } : {},
          ).target,
        providerWriteCount: async (connector) =>
          remote.writeCount(connector.connection.workspaceRef),
        loseNextWriteResponse: (connector, actually) =>
          originals.get(connector)!.loseNextWriteResponse(actually),
        makeCursorsStale: async (connector) =>
          remote.trimFeed(connector.connection.workspaceRef),
      };
    },
  };
}

async function outcomes(h: CrmConformanceHarness): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const testCase of crmConnectorConformanceCases(h)) {
    try {
      result[testCase.id] = await testCase.run();
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'AssertionError') throw error;
      result[testCase.id] = 'violated';
    }
  }
  return result;
}
const only = (all: Record<string, string>, outcome: string): string[] =>
  Object.keys(all).filter((id) => all[id] === outcome);

describe('CRM connector conformance: in-memory reference connector', () => {
  for (const [name, kinds] of Object.entries({ everything, limited })) {
    describe(`${name} declared`, () => {
      for (const testCase of crmConnectorConformanceCases(harness(kinds))) {
        it(`${testCase.id} ${testCase.title}`, async () => {
          const covered = name === 'everything' && ['CRM-02', 'CRM-03'].includes(testCase.id);
          expect(await testCase.run()).toBe(covered ? 'not_applicable' : 'passed');
        });
      }
    });
  }

  it('says which cases a read-only connector cannot answer', async () => {
    const result = await outcomes(harness(readOnly));
    expect(only(result, 'violated')).toEqual([]);
    expect(only(result, 'passed')).toEqual([
      'CRM-01',
      'CRM-02',
      'CRM-04',
      'CRM-05',
      'CRM-08',
      'CRM-16',
    ]);
  });
});

describe('CRM connector conformance catches bad adapters', () => {
  it('one that fakes success for unsupported writes', async () => {
    const result = await outcomes(
      harness(limited, (c) => ({
        write: async (request) => {
          const real = await c.write(request);
          return real.status === 'refused' && real.code === 'CAPABILITY_UNSUPPORTED'
            ? {
                status: 'applied',
                target: { objectType: 'x', externalId: 'made-up' },
                replayed: false,
              }
            : real;
        },
      })),
    );
    expect(only(result, 'violated')).toContain('CRM-02');
  });

  it('one that reports a lost response as a retryable failure', async () => {
    const result = await outcomes(
      harness(everything, (c) => ({
        write: async (request) => {
          const real = await c.write(request);
          return real.status === 'unknown'
            ? { status: 'failed', errorCode: 'TIMEOUT', message: 'timed out', retryable: true }
            : real;
        },
      })),
    );
    expect(only(result, 'violated')).toEqual(['CRM-12', 'CRM-13']);
  });

  it('one that overwrites a newer remote edit', async () => {
    const result = await outcomes(
      harness(everything, (c, remote) => ({
        write: async (request) => {
          const real = await c.write(request);
          if (real.status !== 'conflict') return real;
          remote.countWrite(c.connection.workspaceRef);
          const row = remote.put(c.connection.workspaceRef, request.kind, request.fields, {
            externalId: request.target!.externalId,
          });
          return { status: 'applied', target: row.target, replayed: false };
        },
      })),
    );
    expect(only(result, 'violated')).toEqual(['CRM-11']);
  });

  it('one that restarts from the beginning on a stale cursor', async () => {
    const result = await outcomes(
      harness(everything, (c) => ({
        pullChanges: async (request) => {
          const real = await c.pullChanges(request);
          return real.status === 'refused' && real.code === 'CURSOR_STALE'
            ? c.pullChanges({ ...request, cursor: null })
            : real;
        },
      })),
    );
    expect(only(result, 'violated')).toEqual(['CRM-15']);
  });

  it('one that reads another tenant or keeps answering after disconnect', async () => {
    const result = await outcomes(
      harness(everything, (c) => {
        const { connection } = c;
        const frozen = new InMemoryCrmConnector({
          descriptor: c.descriptor,
          connection,
          remote: new InMemoryCrmRemote(),
        });
        return {
          read: async (request) =>
            request.tenantId === connection.tenantId && c.connection.status === 'active'
              ? c.read(request)
              : frozen.read({ ...request, tenantId: connection.tenantId }),
        };
      }),
    );
    expect(only(result, 'violated')).toEqual(['CRM-05', 'CRM-16']);
  });
});

it('the main entry point does not export the testing helpers', () => {
  expect(Object.keys(core)).not.toContain('InMemoryCrmConnector');
  expect(Object.keys(core)).not.toContain('crmConnectorConformanceCases');
});
