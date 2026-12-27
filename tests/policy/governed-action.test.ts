import { describe, it, expect } from 'vitest';
import {
  Command,
  ManualClock,
  commandActionPayload,
  createAgentActor,
  governedActionFromCommand,
  governedActionSigningBytes,
  hashActionPayload,
  hashGovernedAction,
  issueGovernedActionEnvelope,
  verifyGovernedAction,
  type GovernedActionEnvelope,
  type IssueEnvelopeDeps,
} from '../../src/index.js';
import { AGENT, EARLIER, LATER, NOW, rawRequest } from './sentinel-fixtures.js';
import { AUDIENCE, NONCE, PAYLOAD, TestKeys, action, memoryNonces, verifyDeps } from './action-fixtures.js';

async function issue(
  keys: TestKeys,
  { deps = {}, key = {}, audience = AUDIENCE, act = {} }: {
    deps?: Partial<IssueEnvelopeDeps>; key?: Record<string, unknown>;
    audience?: string; act?: Record<string, unknown>;
  } = {},
): Promise<GovernedActionEnvelope> {
  const result = await issueGovernedActionEnvelope(
    { action: action(act), audience },
    { clock: new ManualClock(NOW), signer: keys.signer('key-1', key), newNonce: () => NONCE, lifetimeMs: 30_000, ...deps },
  );
  if (!result.allowed) throw new Error(result.reasonCode);
  return result.envelope;
}
const ask = (envelope: unknown, overrides: Record<string, unknown> = {}) => ({
  envelope, request: rawRequest, executionId: 'exe_1', payload: PAYLOAD, ...overrides,
});
const down = () => Promise.reject(new Error('down'));

describe('governed action envelope (AIO-169)', () => {
  it('accepts an untouched envelope once, and returns its own payload copy', async () => {
    const keys = new TestKeys();
    const envelope = await issue(keys);
    const deps = verifyDeps(keys);
    const result = await verifyGovernedAction(ask(envelope), deps);
    expect(result).toEqual({
      allowed: true, envelope, actionHash: hashGovernedAction(action()), payload: PAYLOAD,
    });
    expect(result.allowed && result.payload).not.toBe(PAYLOAD);
    expect(await verifyGovernedAction(ask(envelope), deps)).toMatchObject({ reasonCode: 'replayed' });
  });

  it('signs a pinned byte format', async () => {
    const { signature: _signature, ...unsigned } = await issue(new TestKeys());
    expect(new TextDecoder().decode(governedActionSigningBytes(unsigned))).toBe(
      'aion.governed-action-envelope.v1\n' +
        `{"actionId":"gact_1","actorKind":"agent","actorRef":"${AGENT}","audience":"${AUDIENCE}",` +
        '"capability":"crm.write","envelopeVersion":"1","environment":"staging","executionId":"exe_1",' +
        '"expiresAt":"2026-06-01T12:00:30.000Z","issuedAt":"2026-06-01T12:00:00.000Z","keyId":"key-1",' +
        `"missionId":"msn_1","nonce":"${NONCE}","payloadHash":"${hashActionPayload(PAYLOAD)}",` +
        '"policyVersion":"v1","resourceRef":"crm/contact/1","tenantId":"tenant-a"}',
    );
  });

  it('detects a change to any signed field', async () => {
    const keys = new TestKeys();
    const envelope = await issue(keys);
    keys.signer('key-2');
    const changes: Record<string, unknown> = {
      actionId: 'gact_2', executionId: null, tenantId: 'tenant-b', actorKind: 'service',
      actorRef: 'agt_2', missionId: 'msn_2', capability: 'crm.read', resourceRef: 'crm/contact/2',
      environment: 'production', payloadHash: 'a'.repeat(64), policyVersion: 'v2',
      audience: 'runtime/other', nonce: 'x'.repeat(22), issuedAt: EARLIER, expiresAt: LATER,
      keyId: 'key-2', signature: 'AAAA',
    };
    // Every field but the version, which only has one legal value.
    expect(Object.keys(changes).sort()).toEqual(
      Object.keys(envelope).filter((k) => k !== 'envelopeVersion').sort(),
    );
    for (const [field, value] of Object.entries(changes)) {
      expect(
        await verifyGovernedAction(ask({ ...envelope, [field]: value }), verifyDeps(keys)), field,
      ).toMatchObject({ allowed: false, reasonCode: 'signature_invalid' });
    }
  });

  it('refuses a different payload', async () => {
    const keys = new TestKeys();
    const envelope = await issue(keys);
    for (const payload of [{ ...PAYLOAD, note: 'hullo' }, { ...PAYLOAD, extra: 1 }, {}, null]) {
      expect(await verifyGovernedAction(ask(envelope, { payload }), verifyDeps(keys))).toMatchObject({ reasonCode: 'payload_mismatch' });
    }
    expect(await verifyGovernedAction(ask(envelope, { payload: undefined }), verifyDeps(keys))).toMatchObject({ reasonCode: 'malformed_envelope' });
  });

  it('refuses a genuine envelope used for anything else', async () => {
    const keys = new TestKeys();
    const envelope = await issue(keys);
    const { actor, resource } = rawRequest;
    const b = 'tenant-b';
    const cases: [string, Record<string, unknown>][] = [
      ['tenant_mismatch', { request: { ...rawRequest, tenantId: b, actor: { ...actor, tenantId: b }, resource: { ...resource, tenantId: b } } }],
      ['tenant_mismatch', { request: { ...rawRequest, resource: { ...resource, tenantId: b } } }],
      ['environment_mismatch', { request: { ...rawRequest, environment: 'production', actor: { ...actor, environment: 'production' } } }],
      ['stale_identity', { request: { ...rawRequest, actor: { ...actor, expiresAt: NOW } } }],
      ['scope_mismatch', { request: { ...rawRequest, actor: { ...actor, actorRef: 'agt_2' } } }],
      ['scope_mismatch', { request: { ...rawRequest, actor: { ...actor, actorKind: 'service' } } }],
      ['scope_mismatch', { request: { ...rawRequest, missionId: 'msn_2' } }],
      ['scope_mismatch', { request: { ...rawRequest, capability: 'crm.read' } }],
      ['scope_mismatch', { request: { ...rawRequest, resource: { ...resource, resourceRef: 'crm/contact/2' } } }],
      ['scope_mismatch', { executionId: 'exe_2' }],
      ['stale_policy', { request: { ...rawRequest, policyVersion: 'v2' } }],
      ['malformed_envelope', { force: true }],
    ];
    for (const [reasonCode, overrides] of cases) {
      expect(await verifyGovernedAction(ask(envelope, overrides), verifyDeps(keys))).toMatchObject({ allowed: false, reasonCode });
    }
    expect(
      await verifyGovernedAction(ask(envelope), verifyDeps(keys, { audience: 'runtime/other' })),
    ).toMatchObject({ reasonCode: 'wrong_audience' });
  });

  it('enforces the time window, with an exclusive end', async () => {
    const keys = new TestKeys();
    const envelope = await issue(keys);
    const at = (iso: string) => verifyDeps(keys, { clock: new ManualClock(iso) });
    expect(await verifyGovernedAction(ask(envelope), at('2026-06-01T12:00:29.999Z'))).toMatchObject({ allowed: true });
    expect(await verifyGovernedAction(ask(envelope), at('2026-06-01T12:00:30.000Z'))).toMatchObject({ reasonCode: 'expired' });
    expect(await verifyGovernedAction(ask(envelope), at('2026-06-01T11:59:59.999Z'))).toMatchObject({ reasonCode: 'not_yet_valid' });
    expect(await verifyGovernedAction(ask(envelope), verifyDeps(keys, { maxLifetimeMs: 29_999 }))).toMatchObject({ reasonCode: 'lifetime_exceeded' });
  });

  it('refuses unknown, revoked, out-of-scope and unreadable keys', async () => {
    const cases: [string, Record<string, unknown>][] = [
      ['key_not_valid', { revoked: true }],
      ['key_not_valid', { environment: 'production' }],
      ['key_not_valid', { tenants: ['tenant-b'] }],
      ['key_not_valid', { activeFrom: LATER }],
      ['key_not_valid', { retiredAt: NOW }],
      ['key_unavailable', { keyId: 'key-9' }],
      ['key_unavailable', { revoked: undefined }],
    ];
    for (const [reasonCode, key] of cases) {
      const keys = new TestKeys();
      const envelope = await issue(keys, { key });
      expect(await verifyGovernedAction(ask(envelope), verifyDeps(keys))).toMatchObject({ allowed: false, reasonCode });
    }
    const keys = new TestKeys();
    const envelope = await issue(keys);
    keys.records.delete('key-1');
    expect(await verifyGovernedAction(ask(envelope), verifyDeps(keys))).toMatchObject({ reasonCode: 'unknown_key' });
  });

  it('honours rotation: earlier envelopes finish, later ones are refused', async () => {
    const keys = new TestKeys();
    const envelope = await issue(keys, { key: { retiredAt: '2026-06-01T12:00:10.000Z' } });
    const clock = new ManualClock('2026-06-01T12:00:20.000Z');
    expect(await verifyGovernedAction(ask(envelope), verifyDeps(keys, { clock }))).toMatchObject({ allowed: true });
  });

  it('refuses when a dependency fails or gives anything but true', async () => {
    const keys = new TestKeys();
    const envelope = await issue(keys);
    const { verifier } = keys;
    const odd = (v: unknown) => async () => v as boolean;
    const cases: [string, Parameters<typeof verifyDeps>[1]][] = [
      ['key_unavailable', { verifier: { ...verifier, lookupKey: down } }],
      ['key_unavailable', { verifier: { ...verifier, verify: down } }],
      ['signature_invalid', { verifier: { ...verifier, verify: odd('true') } }],
      ['nonce_unavailable', { nonces: { claim: down } }],
      ['nonce_unavailable', { nonces: { claim: odd(undefined) } }],
      ['envelope_misconfigured', { audience: '' }],
      ['envelope_misconfigured', { maxLifetimeMs: Infinity }],
      ['envelope_misconfigured', { clock: { now: () => new Date(NaN), isoNow: () => '' } }],
    ];
    for (const [reasonCode, overrides] of cases) {
      expect(await verifyGovernedAction(ask(envelope), verifyDeps(keys, overrides))).toMatchObject({ allowed: false, reasonCode });
    }
    for (const input of [undefined, null, ask(undefined), ask({ ...envelope, alg: 'none' }), ask({ ...envelope, audience: '*' })]) {
      expect(await verifyGovernedAction(input, verifyDeps(keys))).toMatchObject({ reasonCode: 'malformed_envelope' });
    }
  });

  it('does not burn a nonce on refusal, and re-checks time after a slow claim', async () => {
    const keys = new TestKeys();
    const envelope = await issue(keys);
    const nonces = memoryNonces();
    expect(await verifyGovernedAction(ask(envelope, { payload: {} }), verifyDeps(keys, { nonces }))).toMatchObject({ allowed: false });
    const late = new ManualClock(LATER);
    const lateRequest = { ...rawRequest, actor: { ...rawRequest.actor, expiresAt: '2026-06-01T14:00:00.000Z' } };
    expect(await verifyGovernedAction(ask(envelope, { request: lateRequest }), verifyDeps(keys, { nonces, clock: late }))).toMatchObject({ reasonCode: 'expired' });
    expect(await verifyGovernedAction(ask(envelope), verifyDeps(keys, { nonces }))).toMatchObject({ allowed: true });

    const clock = new ManualClock(NOW);
    const claim = async () => { clock.advance(30_000); return true; };
    expect(await verifyGovernedAction(ask(envelope), verifyDeps(keys, { clock, nonces: { claim } }))).toMatchObject({ reasonCode: 'expired' });
  });

  it('issues nothing when misconfigured or when signing fails', async () => {
    const keys = new TestKeys();
    const cases: [string, Parameters<typeof issue>[1]][] = [
      ['envelope_misconfigured', { deps: { lifetimeMs: 0 } }],
      ['malformed_envelope', { deps: { newNonce: () => 'short' } }],
      ['malformed_envelope', { audience: '*' }],
      ['signing_failed', { deps: { signer: { keyId: 'k', sign: down } } }],
      ['signing_failed', { deps: { signer: { keyId: 'k', sign: async () => '' } } }],
    ];
    for (const [reasonCode, options] of cases) {
      await expect(issue(keys, options)).rejects.toThrow(reasonCode);
    }
  });
});

describe('mapping an existing Command (AIO-169)', () => {
  const command = (overrides: Record<string, unknown> = {}) =>
    Command.parse({
      commandId: 'cmd_1', requestId: 'req_1', missionId: 'msn_1', name: 'WriteNote',
      actor: createAgentActor({ name: 'w', purpose: 'test', owner: 'test', agentId: 'agt_1', agentUri: AGENT, tenantId: 'tenant-a' }),
      capability: 'crm.write', executionId: 'exe_1', tenantId: 'tenant-a',
      payload: PAYLOAD, createdAt: NOW, ...overrides,
    });
  const extra = {
    actionId: action().actionId, resourceRef: 'crm/contact/1', environment: 'staging', policyVersion: 'v1',
  } as const;

  it('binds what would run, not only the payload', () => {
    const mapped = governedActionFromCommand(command(), extra);
    expect(mapped).toEqual(action({ payloadHash: hashActionPayload(commandActionPayload(command())) }));
    for (const change of [{ payload: {} }, { toolId: 'tool_1' }, { name: 'Other' }, { serviceKey: 'crm.note@1' }]) {
      expect(governedActionFromCommand(command(change), extra).payloadHash).not.toBe(mapped.payloadHash);
    }
  });

  it('refuses a command without one clear tenant and mission', () => {
    for (const change of [{ tenantId: 'tenant-b' }, { resourceTenantId: 'tenant-b' }, { missionId: undefined }]) {
      const changed = command(change);
      expect(() => governedActionFromCommand(changed, extra)).toThrow();
    }
  });
});
