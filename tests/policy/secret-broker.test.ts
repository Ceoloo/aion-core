import { inspect } from 'node:util';
import { describe, it, expect } from 'vitest';
import {
  CredentialHandle,
  InMemorySecretBroker,
  ManualClock,
  SecretBrokerRecord,
  type InMemorySecretBrokerConfig,
} from '../../src/index.js';
import { AGENT, LATER, NOW, rawRequest } from './sentinel-fixtures.js';

type Fields = Record<string, unknown>;
const VALUE = 'synthetic-alpha-"quoted"/0001';
const OTHER = 'synthetic-bravo-0002';
const REF = 'vault:crm/token';
const down = () => Promise.reject(new Error('down'));

function setup(overrides: Partial<InMemorySecretBrokerConfig> = {}) {
  const clock = new ManualClock(NOW);
  const seen: string[] = [];
  let minted = 0;
  const broker = new InMemorySecretBroker({
    clock,
    newHandleId: () => `crh_${++minted}`,
    authorize: () => true,
    maxTtlMs: 60_000,
    secrets: [
      { tenantId: 'tenant-a', environment: 'staging', secretRef: REF, value: VALUE },
      { tenantId: 'tenant-b', environment: 'staging', secretRef: REF, value: OTHER },
      { tenantId: 'tenant-a', environment: 'development', secretRef: 'vault:dev/only', value: OTHER },
    ],
    operations: {
      'crm.write': (secret, input) => { seen.push(secret); return { ok: true, input }; },
      echo: (secret) => ({ nested: [`Bearer ${secret}`] }),
      echo_hex: (secret) => Buffer.from(secret).toString('hex'),
      echo_url: (secret) => `https://x.test/?t=${encodeURIComponent(secret)}`,
      leak_error: (secret) => { throw new Error(`401 for ${secret}`); },
      odd: (secret) => new Map([['k', secret]]),
    },
    ...overrides,
  });
  return { broker, clock, seen };
}
const ask = (overrides: Fields = {}) => ({
  request: rawRequest, executionId: 'exe_1', secretRef: REF, operation: 'crm.write', ttlMs: 30_000, ...overrides,
});
const using = (overrides: Fields = {}) => ({
  handleId: 'crh_1', request: rawRequest, executionId: 'exe_1', input: { note: 'hi' }, ...overrides,
});
const revoking = (overrides: Fields = {}) => ({ handleId: 'crh_1', tenantId: 'tenant-a', revokedBy: rawRequest.actor, ...overrides });
const inTenantB = {
  ...rawRequest, tenantId: 'tenant-b',
  actor: { ...rawRequest.actor, tenantId: 'tenant-b' }, resource: { ...rawRequest.resource, tenantId: 'tenant-b' },
};
/** Every way this repo's callers might print something. */
const printed = (...values: unknown[]) =>
  values.map((v) => `${JSON.stringify(v)} ${inspect(v, { depth: null, showHidden: true })} ${String(v)}`).join('\n');
const leaks = (text: string) => [VALUE, OTHER, 'alpha', 'bravo'].some((s) => text.includes(s));

describe('secret broker (AIO-174)', () => {
  it('runs an operation without handing over the secret', async () => {
    const { broker, seen } = setup();
    const issued = await broker.issue(ask());
    if (!issued.allowed) throw new Error(issued.reasonCode);
    expect(CredentialHandle.parse(issued.handle)).toMatchObject({
      handleId: 'crh_1', tenantId: 'tenant-a', environment: 'staging', actorRef: AGENT, expiresAt: '2026-06-01T12:00:30.000Z',
    });
    const used = await broker.use(using());
    expect(used).toEqual({ allowed: true, output: { ok: true, input: { note: 'hi' } } });
    expect(seen).toEqual([VALUE]);
    expect(leaks(printed(issued, used, broker, broker.records()))).toBe(false);
  });

  it('withholds the secret from outputs and errors', async () => {
    for (const [operation, reasonCode] of [
      ['echo', 'secret_in_output'], ['echo_hex', 'secret_in_output'], ['echo_url', 'secret_in_output'],
      ['leak_error', 'operation_failed'], ['odd', 'operation_failed'],
    ]) {
      const { broker } = setup();
      await broker.issue(ask({ operation }));
      const result = await broker.use(using());
      expect(result).toMatchObject({ allowed: false, reasonCode });
      expect(leaks(printed(result, broker, broker.records()))).toBe(false);
    }
  });

  it('keeps metadata-only records of every attempt', async () => {
    const { broker } = setup();
    await broker.issue(ask());
    await broker.use(using({ input: { password: 'in-the-input' } }));
    await broker.revoke(revoking());
    await broker.use(using());
    await broker.use({ junk: VALUE });
    const records = broker.records();
    expect(records.map((r) => [r.event, r.outcome])).toEqual([
      ['issue', 'ok'], ['use', 'ok'], ['revoke', 'ok'], ['use', 'handle_revoked'], ['use', 'malformed_request'],
    ]);
    for (const r of records) expect(SecretBrokerRecord.parse(r)).toEqual(r);
    expect(printed(records)).not.toContain('in-the-input');
    expect(leaks(printed(records))).toBe(false);
  });

  it('separates tenants and environments', async () => {
    const { broker, seen } = setup();
    await broker.issue(ask());
    // Tenant B cannot use A's handle, and cannot tell that it exists.
    expect(await broker.use(using({ request: inTenantB }))).toMatchObject({ reasonCode: 'unknown_handle' });
    expect(await broker.revoke(revoking({ tenantId: 'tenant-b', revokedBy: inTenantB.actor }))).toMatchObject({ reasonCode: 'unknown_handle' });
    expect(await broker.revoke(revoking({ revokedBy: inTenantB.actor }))).toMatchObject({ reasonCode: 'tenant_mismatch' });
    // The same name in B is B's own secret.
    await broker.issue(ask({ request: inTenantB }));
    await broker.use(using({ handleId: 'crh_2', request: inTenantB }));
    expect(seen).toEqual([OTHER]);

    expect(await broker.issue(ask({ secretRef: 'vault:dev/only' }))).toMatchObject({ reasonCode: 'unknown_secret' });
    const dev = { ...rawRequest, environment: 'development', actor: { ...rawRequest.actor, environment: 'development' } };
    expect(await broker.use(using({ request: dev }))).toMatchObject({ reasonCode: 'environment_mismatch' });
    expect(await broker.issue(ask({ request: { ...rawRequest, environment: 'development' } }))).toMatchObject({ reasonCode: 'environment_mismatch' });
    expect(await broker.issue(ask({ request: { ...rawRequest, resource: inTenantB.resource } }))).toMatchObject({ reasonCode: 'tenant_mismatch' });
  });

  it('only works for the scope it was issued for', async () => {
    const { broker, seen } = setup();
    await broker.issue(ask());
    for (const change of [
      { executionId: 'exe_2' },
      { request: { ...rawRequest, missionId: 'msn_2' } },
      { request: { ...rawRequest, capability: 'crm.read' } },
      { request: { ...rawRequest, resource: { ...rawRequest.resource, resourceRef: 'crm/contact/2' } } },
      { request: { ...rawRequest, actor: { ...rawRequest.actor, actorRef: 'agt_2' } } },
      { request: { ...rawRequest, actor: { ...rawRequest.actor, actorKind: 'service' } } },
    ]) {
      expect(await broker.use(using(change))).toMatchObject({ allowed: false, reasonCode: 'scope_mismatch' });
    }
    expect(seen).toEqual([]);
  });

  it('expires, and is never issued for too long', async () => {
    const { broker, clock, seen } = setup({ maxTtlMs: 7_200_000 });
    await broker.issue(ask());
    clock.advance(30_000);
    expect(await broker.use(using())).toMatchObject({ reasonCode: 'handle_expired' });
    expect(seen).toEqual([]);
    expect(await broker.issue(ask({ ttlMs: 7_200_001 }))).toMatchObject({ reasonCode: 'lifetime_exceeded' });
    // Capped by the actor's own verification.
    expect(await broker.issue(ask({ ttlMs: 7_200_000 }))).toMatchObject({ handle: { expiresAt: LATER } });
  });

  it('stops at once when revoked, even while a use is being authorized', async () => {
    const { broker, seen } = setup();
    await broker.issue(ask());
    expect(await broker.revoke(revoking())).toEqual({ allowed: true, replayed: false });
    expect(await broker.revoke(revoking())).toEqual({ allowed: true, replayed: true });
    expect(await broker.use(using())).toMatchObject({ reasonCode: 'handle_revoked' });

    let calls = 0;
    const racing: InMemorySecretBroker = setup({
      authorize: async () => {
        if (++calls === 2) await racing.revoke(revoking());
        return true;
      },
    }).broker;
    await racing.issue(ask());
    expect(await racing.use(using())).toMatchObject({ reasonCode: 'handle_revoked' });
    expect(seen).toEqual([]);
  });

  it('asks for authorization again at each use', async () => {
    let allowed: unknown = true;
    const { broker, seen } = setup({ authorize: () => allowed });
    await broker.issue(ask());
    allowed = false;
    expect(await broker.use(using())).toMatchObject({ reasonCode: 'not_authorized' });
    allowed = 'yes';
    expect(await broker.issue(ask())).toMatchObject({ reasonCode: 'not_authorized' });
    expect(seen).toEqual([]);
    expect(await setup({ authorize: down }).broker.issue(ask())).toMatchObject({ reasonCode: 'authorization_unavailable' });
  });

  it('follows a rotated secret', async () => {
    const { broker, seen } = setup();
    await broker.issue(ask());
    broker.setSecret({ tenantId: 'tenant-a', environment: 'staging', secretRef: REF, value: 'synthetic-charlie-3' });
    await broker.use(using());
    expect(seen).toEqual(['synthetic-charlie-3']);
  });

  it('refuses malformed, unknown and misconfigured requests', async () => {
    const { broker } = setup();
    for (const input of [undefined, ask({ secretRef: VALUE }), ask({ ttlMs: 0 }), ask({ value: VALUE })]) {
      const result = await broker.issue(input);
      expect(result).toMatchObject({ allowed: false, reasonCode: 'malformed_request' });
      expect(leaks(printed(result))).toBe(false);
    }
    expect(await broker.issue(ask({ operation: 'crm.delete' }))).toMatchObject({ reasonCode: 'unknown_operation' });
    expect(await broker.use(using())).toMatchObject({ reasonCode: 'unknown_handle' });
    expect(await broker.issue(ask({ request: { ...rawRequest, actor: { ...rawRequest.actor, expiresAt: NOW } } }))).toMatchObject({ reasonCode: 'stale_identity' });
    expect(await broker.revoke(revoking({ revokedBy: { ...rawRequest.actor, expiresAt: NOW } }))).toMatchObject({ reasonCode: 'stale_identity' });
    const fixed = setup({ newHandleId: () => 'crh_same' }).broker;
    expect(await fixed.issue(ask())).toMatchObject({ allowed: true });
    expect(await fixed.issue(ask())).toMatchObject({ reasonCode: 'broker_misconfigured' });
    expect(await setup({ maxTtlMs: 0 }).broker.issue(ask())).toMatchObject({ reasonCode: 'broker_misconfigured' });
  });

  it('cannot be loaded with a real or production secret, and does not repeat it', () => {
    const base = { tenantId: 'tenant-a', environment: 'staging' as const, secretRef: REF, value: VALUE };
    for (const bad of [{ value: 'looks-real-enough-1234' }, { value: 'synthetic-' }, { environment: 'production' as never }, { secretRef: 'crm' }]) {
      let message = '';
      try { setup({ secrets: [{ ...base, ...bad }] }); } catch (error) { message = String(error); }
      expect(message).toMatch(/synthetic test secrets only|must look like/);
      expect(message).not.toMatch(/looks-real|alpha/);
    }
  });
});
