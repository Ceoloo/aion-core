# Sentinel authority contracts

Status: **foundation only. Nothing here is wired in.** The orchestrator,
`PolicyEngine` and every adapter behave exactly as before. RFC-SEC-002, 003, 004
and 006 in `aion-docs` are still *Proposed*; this code does not ratify them.

| Issue | Contract (`src/contracts/`) | Evaluator (`src/policy/`) |
|---|---|---|
| AIO-166 Policy Kernel | `policy-kernel.ts` | `evaluatePolicyKernel`, `kernelDecisionPermits` |
| AIO-167 Identity Registry | `identity-registry.ts` | `evaluateIdentity` |
| AIO-168 Mission Authority | `mission-authority.ts` | `evaluateMissionAuthority`, `delegateMissionAuthority` |
| AIO-170 Capability Grants | `capability-grant.ts` | `evaluateCapabilityGrant`, `revokeCapabilityGrant` |

## Rules they share

- Clock, id source and every lookup are injected. Nothing reads a global.
- Unknown, missing, malformed, expired or unreadable input is denied. Schemas
  are strict, so an unrecognised field is malformed.
- Expiry is exclusive: at the expiry instant, access is gone. The clock is read
  after the lookups, so slow reads count against the caller.
- References match exactly. Only a policy rule can say `*`, and it must say so.
- Reasons are fixed text per code and never repeat caller input.

## How they fit together

```text
authenticate → evaluateIdentity ─► VerifiedActor ─► KernelRequest
                                                      │
              evaluateMissionAuthority ◄──────────────┤
              evaluateCapabilityGrant (runs the kernel) ◄┘
```

Each check is necessary and none is sufficient. An enforcement point must run
the identity, mission and grant checks, and the existing `PolicyEngine` checks.
A grant names its mission authority but does not evaluate it.

Only `ALLOW` means go. A `REQUIRE_*` decision lists every obligation, and all of
them must be met, not only the one in the headline.

## Mapping to existing contracts

Where an RFC and existing code differ, the code was kept.

| RFC term | Existing contract | Mapping |
|---|---|---|
| Six decisions | `PolicyDecisionKind` has three | `toPolicyDecisionKind`: quorum, isolation and redaction become `DENY`, because one approval would clear `REQUIRE_APPROVAL` |
| Decision in evidence | `AuthorizationDecision` | `toAuthorizationDecision`: every `REQUIRE_*` is `gated` |
| Service / system identity | `ActorType` | `IDENTITY_KIND_BY_ACTOR_TYPE`: `system` is a service; devices and tools have no `Actor` |
| Delegation principals | `PrincipalKind` | `PRINCIPAL_KINDS_BY_IDENTITY_KIND`: services and devices have none, so they cannot hold a mission |
| Revocation, environment | `RevocationState`, `RegistryEnvironment` | Reused as they are |
| Agent record | `AgentActor` | `identityRecordFromAgentActor`; `owner` is free text, so a sponsor reference is supplied separately |
| Mission scope and delegation | `DelegatedAuthority` | Embedded, with `authoritySubsumes`; budget, expiry and status become mandatory |
| Data classification | `dataScopes`, `resourceDataClasses` | Reused; no classification scale exists, so none was invented |
| Capability grant | `AutonomyGrant` | Different thing: an autonomy grant may waive an approval, a capability grant never does. See [the gap matrix](autonomy-and-capability-grants.md) |

## What the caller must still provide

- **Authentication.** `VerifiedActor` can be checked for shape and expiry, not
  truth. Never build it from a request body.
- **Atomic claims.** Budget and duplicate-use checks are reads. Reserving spend
  and claiming an execution need a transaction in the store.
- **Lookup timeouts.** A rejected lookup is denied. One that never settles gives
  no decision.
- **Canonical references.** Matching is exact and case-sensitive, so an alias
  would slip past a deny rule that names the other spelling.
- **Mission approval.** `verifyApproval` must return `true`. RFC-SEC-008 owns
  what that means.
- **Provenance.** `PolicyEngine.authorize` checks `provenanceId`; the mission
  evaluator does not.

## Open decisions

1. Ratify the RFCs, or change them.
2. Decision lifetime and identity re-verification age. Both are required
   settings with no default.
3. Who may revoke a grant. Today any verified identity in the tenant can
   produce a receipt; the caller must restrict it.
4. Whether a human may sponsor themselves. They can here, to end the chain.
   Sponsors are checked one hop up.
5. The delegation depth limit, currently 8.
