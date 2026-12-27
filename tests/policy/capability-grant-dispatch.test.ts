import { describe, it, expect } from 'vitest';
import { evaluateCapabilityGrant, type CapabilityGrantDeps } from '../../src/index.js';
import { NOW, bundle, kernelDeps, rule } from './sentinel-fixtures.js';
import {
  AtomicGrantStore,
  CheckThenWriteStore,
  EXPIRES,
  UniqueUseOnlyStore,
  dispatch,
  rawGrant,
  revoke,
  useBy,
} from './grant-store-fixtures.js';

/** AIO-170: expiry, revocation race, replay and fail-closed, end to end. */
const LIFETIME_MS = Date.parse(EXPIRES) - Date.parse(NOW);

function counter() {
  let count = 0;
  return { effect: () => { count += 1; }, count: () => count };
}

describe('expiry at the boundary instant', () => {
  it.each([
    [LIFETIME_MS - 1, 'claimed', 1],
    [LIFETIME_MS, 'stale_grant', 0],
    [LIFETIME_MS + 1, 'stale_grant', 0],
  ])('%d ms after issue, the check gives %s', async (elapsed, outcome, effects) => {
    const store = new AtomicGrantStore();
    const { effect, count } = counter();
    store.clock.advance(elapsed);
    expect(await dispatch(useBy(), store, effect)).toBe(outcome);
    expect(count()).toBe(effects);
  });

  it.each([
    [LIFETIME_MS - 1, 'claimed', 1],
    [LIFETIME_MS, 'expired', 0],
  ])('%d ms passing between check and claim gives %s', async (elapsed, outcome, effects) => {
    const store = new AtomicGrantStore();
    const { effect, count } = counter();
    expect(
      await dispatch(useBy(), store, effect, () => { store.clock.advance(elapsed); }),
    ).toBe(outcome);
    expect(count()).toBe(effects);
  });
});

describe('revocation landing between check and dispatch', () => {
  const revokedInGap = async (store: AtomicGrantStore) => {
    const { effect, count } = counter();
    const outcome = await dispatch(useBy(), store, effect, async () => { await revoke(store); });
    return { outcome, effects: count() };
  };

  it('the check alone cannot see it: the claim has to', async () => {
    expect(await revokedInGap(new AtomicGrantStore())).toEqual({ outcome: 'revoked', effects: 0 });
    // A claim that only de-duplicates lets the revoked grant act.
    expect(await revokedInGap(new UniqueUseOnlyStore())).toEqual({ outcome: 'claimed', effects: 1 });
  });

  /** Revoke while the claim is in flight, and report the commit order. */
  const revokedMidClaim = async (store: AtomicGrantStore) => {
    const claim = store.claim({
      grantId: 'cgr_1', executionId: 'exe_1', policyVersion: 'v1', expiresAt: EXPIRES,
    });
    const receipt = store.saveReceipt({
      revocationId: 'cgrv_race', grantId: 'cgr_1', tenantId: 'tenant-a',
      revokedByKind: 'agent', revokedByRef: 'x', reason: 'race', revokedAt: NOW,
    } as Parameters<AtomicGrantStore['saveReceipt']>[0]);
    await Promise.all([claim, receipt]);
    return store.journal;
  };

  it('no use may commit after the receipt; checking and writing separately breaks that', async () => {
    expect(await revokedMidClaim(new AtomicGrantStore())).toEqual(['used:exe_1', 'revoked']);
    expect(await revokedMidClaim(new CheckThenWriteStore())).toEqual(['revoked', 'used:exe_1']);
  });

  it('a claim that committed first stands, and nothing after it does', async () => {
    const store = new AtomicGrantStore();
    const { effect, count } = counter();
    expect(await dispatch(useBy('exe_1'), store, effect)).toBe('claimed');
    await revoke(store);
    expect(await dispatch(useBy('exe_2'), store, effect)).toBe('grant_revoked');
    expect(count()).toBe(1);
  });
});

describe('replay', () => {
  it('refuses the same execution again', async () => {
    const store = new AtomicGrantStore();
    const { effect, count } = counter();
    expect(await dispatch(useBy(), store, effect)).toBe('claimed');
    expect(await dispatch(useBy(), store, effect)).toBe('duplicate_execution');
    expect(count()).toBe(1);
  });

  it('two at once both pass the check; only an atomic claim keeps it to one effect', async () => {
    const run = async (store: AtomicGrantStore) => {
      const { effect, count } = counter();
      // Hold both callers after the check until each has passed it.
      let waiting = 0;
      let open!: () => void;
      const bothChecked = new Promise<void>((resolve) => { open = resolve; });
      const barrier = () => {
        waiting += 1;
        if (waiting === 2) open();
        return bothChecked;
      };
      const outcomes = await Promise.all([
        dispatch(useBy(), store, effect, barrier),
        dispatch(useBy(), store, effect, barrier),
      ]);
      return { outcomes: outcomes.sort(), effects: count() };
    };
    expect(await run(new AtomicGrantStore())).toEqual({ outcomes: ['already_used', 'claimed'], effects: 1 });
    expect(await run(new CheckThenWriteStore())).toEqual({ outcomes: ['claimed', 'claimed'], effects: 2 });
  });

  it('is per execution id: a new id is a new use, so the enforcement point mints it', async () => {
    const store = new AtomicGrantStore();
    const { effect, count } = counter();
    expect(await dispatch(useBy('exe_1'), store, effect)).toBe('claimed');
    expect(await dispatch(useBy('exe_2'), store, effect)).toBe('claimed');
    expect(count()).toBe(2);
  });
});

describe('duplicate revocation', () => {
  it('two at once mint two receipts, and the store keeps the first for both', async () => {
    const store = new AtomicGrantStore();
    const [a, b] = await Promise.all([revoke(store, 'first'), revoke(store, 'second')]);
    expect(a).toEqual(b);
    expect(store.receipts.get('cgr_1')).toEqual(a);
    expect(store.journal).toEqual(['revoked']);

    store.clock.advance(5_000);
    expect(await revoke(store, 'third')).toEqual(a);
    expect(await dispatch(useBy(), store, () => undefined)).toBe('grant_revoked');
  });
});

describe('deny precedence', () => {
  const denied = (version = 'v1') =>
    bundle([rule(), rule({ ruleId: 'no', effect: 'DENY' })], { version });

  it('an explicit deny beats a valid grant', async () => {
    const store = new AtomicGrantStore();
    store.policy = denied();
    const { effect, count } = counter();
    expect(await dispatch(useBy(), store, effect)).toBe('policy_denied');
    expect(count()).toBe(0);
  });

  it('a deny published between check and claim stops the claim, as a new policy version', async () => {
    const store = new AtomicGrantStore();
    const { effect, count } = counter();
    expect(
      await dispatch(useBy(), store, effect, () => { store.policy = denied('v2'); }),
    ).toBe('policy_changed');
    expect(count()).toBe(0);
  });

  it('a deny is final before the grant is even read', async () => {
    let reads = 0;
    const read = () => { reads += 1; return null; };
    expect(
      await evaluateCapabilityGrant(useBy(), {
        kernel: kernelDeps(denied()), lookupGrant: read, lookupRevocation: read, lookupUse: read,
      }),
    ).toMatchObject({ decision: 'DENY', reasonCode: 'policy_denied' });
    expect(reads).toBe(0);
  });
});

describe('unavailable lookups', () => {
  const healthy: CapabilityGrantDeps = {
    kernel: kernelDeps(),
    lookupGrant: () => rawGrant(),
    lookupRevocation: () => null,
    lookupUse: () => null,
  };
  const throws = () => { throw new Error('store down at 10.0.0.1'); };
  const rejects = () => Promise.reject(new Error('store down at 10.0.0.1'));

  it.each([
    ['lookupGrant', 'grant_unavailable'],
    ['lookupRevocation', 'revocation_unavailable'],
    ['lookupUse', 'use_unavailable'],
  ] as const)('%s failing denies with %s and leaks nothing', async (name, reasonCode) => {
    expect(await evaluateCapabilityGrant(useBy(), healthy)).toMatchObject({ decision: 'ALLOW' });
    for (const lookup of [throws, rejects]) {
      const decision = await evaluateCapabilityGrant(useBy(), { ...healthy, [name]: lookup });
      expect(decision).toMatchObject({ decision: 'DENY', reasonCode, expiresAt: null });
      expect(decision.reason).not.toContain('10.0.0.1');
    }
  });

  it('a policy store that is down denies, whatever the grant says', async () => {
    for (const lookupPolicy of [throws, rejects]) {
      expect(
        await evaluateCapabilityGrant(useBy(), { ...healthy, kernel: kernelDeps(undefined, { lookupPolicy }) }),
      ).toMatchObject({ decision: 'DENY', reasonCode: 'policy_denied' });
    }
  });

  it('a claim that cannot be made means no effect', async () => {
    const store = new AtomicGrantStore();
    store.claim = rejects;
    const { effect, count } = counter();
    await expect(dispatch(useBy(), store, effect)).rejects.toThrow();
    expect(count()).toBe(0);
  });
});
