import { describe, it, expect } from 'vitest';
import {
  AutonomyGrant,
  CapabilityGrant,
  evaluateAutonomy,
  evaluateCapabilityGrant,
} from '../../src/index.js';
import { NOW, bundle, kernelDeps, rule } from './sentinel-fixtures.js';
import { rawGrant, useBy } from './grant-store-fixtures.js';

/**
 * AIO-170: why there is no autonomy → capability mapping. See
 * docs/autonomy-and-capability-grants.md.
 */
const autonomy = AutonomyGrant.parse({
  grantId: 'agr_1',
  agentId: 'agt_1',
  serviceKey: 'crm.write@1',
  capability: 'crm.write',
  tenantId: 'tenant-a',
  environment: 'staging',
  currentLevel: 'L4',
  eligibleLevel: 'L4',
  evidence: { sampleCount: 25, successRate: 1, policyViolationRate: 0, humanInterventionRate: 0, evalScore: 1 },
  grantReason: 'fixture',
  grantedBy: 'human',
  l4Allowed: true,
  lastReviewedAt: NOW,
  createdAt: NOW,
});

describe('autonomy grants are not capability grants', () => {
  it('the fullest autonomy grant still leaves the exact scope unstated', () => {
    // Everything an autonomy grant can honestly supply, in contract terms.
    const known = {
      grantId: 'cgr_1',
      actorKind: 'agent',
      actorRef: autonomy.agentId,
      tenantId: autonomy.tenantId,
      capability: autonomy.capability,
      environment: autonomy.environment,
      issuedAt: autonomy.createdAt,
      obligations: [],
    };
    const parsed = CapabilityGrant.safeParse(known);
    expect(parsed.success).toBe(false);
    // If this list ever shrinks, revisit the decision not to map.
    expect(parsed.error?.issues.map((i) => i.path.join('.')).sort()).toEqual([
      'expiresAt', 'missionAuthorityId', 'missionId', 'policyVersion', 'resourceRef',
    ]);
  });

  it('one stored where a capability grant belongs is refused', async () => {
    expect(
      await evaluateCapabilityGrant(useBy(), {
        kernel: kernelDeps(), lookupGrant: () => autonomy, lookupRevocation: () => null, lookupUse: () => null,
      }),
    ).toMatchObject({ decision: 'DENY', reasonCode: 'malformed_grant' });
  });

  it('one waives an approval; the other leaves the approval standing', async () => {
    expect(
      evaluateAutonomy({ grant: autonomy, riskLevel: 'R2', baselineRequiresApproval: true }),
    ).toMatchObject({ decision: 'ALLOW', waivesApproval: true });

    const kernel = kernelDeps(
      bundle([rule({ effect: 'REQUIRE_APPROVAL', obligation: { kind: 'approval' } })]),
    );
    expect(
      await evaluateCapabilityGrant(useBy(), {
        kernel, lookupGrant: () => rawGrant(), lookupRevocation: () => null, lookupUse: () => null,
      }),
    ).toMatchObject({ decision: 'REQUIRE_APPROVAL', obligations: [{ kind: 'approval' }] });
  });

  it('an autonomy grant has no expiry: only its status stops it', () => {
    const old = { ...autonomy, createdAt: '2020-01-01T00:00:00.000Z', lastReviewedAt: '2020-01-01T00:00:00.000Z' };
    const waives = (grant: AutonomyGrant) =>
      evaluateAutonomy({ grant, riskLevel: 'R1', baselineRequiresApproval: true }).waivesApproval;
    expect(waives(old)).toBe(true);
    for (const status of ['revoked', 'expired', 'superseded'] as const) {
      expect(waives({ ...old, status })).toBe(false);
    }
  });
});
