import { generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import {
  GovernedAction,
  ManualClock,
  hashActionPayload,
  type EnvelopeSigner,
  type VerifyEnvelopeDeps,
} from '../../src/index.js';
import { AGENT, EARLIER, NOW } from './sentinel-fixtures.js';

/** Synthetic fixtures for the Sentinel action tests. Keys are made per run. */
export const PAYLOAD = { note: 'hello', tags: ['a', 'b'] };
export const AUDIENCE = 'runtime/gateway-test';
export const NONCE = 'nonce-0123456789-abcdef';

export const action = (overrides: Record<string, unknown> = {}): GovernedAction =>
  GovernedAction.parse({
    actionId: 'gact_1',
    executionId: 'exe_1',
    tenantId: 'tenant-a',
    actorKind: 'agent',
    actorRef: AGENT,
    missionId: 'msn_1',
    capability: 'crm.write',
    resourceRef: 'crm/contact/1',
    environment: 'staging',
    payloadHash: hashActionPayload(PAYLOAD),
    policyVersion: 'v1',
    ...overrides,
  });

export class TestKeys {
  readonly records = new Map<string, Record<string, unknown>>();
  private readonly publicKeys = new Map<string, KeyObject>();

  signer(keyId: string, record: Record<string, unknown> = {}): EnvelopeSigner {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    this.publicKeys.set(keyId, publicKey);
    this.records.set(keyId, {
      keyId, tenants: ['tenant-a'], environment: 'staging',
      activeFrom: EARLIER, retiredAt: null, revoked: false, ...record,
    });
    return {
      keyId,
      sign: async (message) => sign(null, message, privateKey).toString('base64url'),
    };
  }

  readonly verifier: VerifyEnvelopeDeps['verifier'] = {
    lookupKey: async ({ keyId }) => this.records.get(keyId) ?? null,
    verify: async ({ keyId, message, signature }) =>
      verify(null, message, this.publicKeys.get(keyId)!, Buffer.from(signature, 'base64url')),
  };
}

export function memoryNonces(): VerifyEnvelopeDeps['nonces'] {
  const seen = new Set<string>();
  return {
    claim: async ({ tenantId, audience, nonce }) => {
      const key = JSON.stringify([tenantId, audience, nonce]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    },
  };
}

export const verifyDeps = (
  keys: TestKeys,
  overrides: Partial<VerifyEnvelopeDeps> = {},
): VerifyEnvelopeDeps => ({
  clock: new ManualClock(NOW),
  audience: AUDIENCE,
  verifier: keys.verifier,
  nonces: memoryNonces(),
  maxLifetimeMs: 60_000,
  ...overrides,
});
