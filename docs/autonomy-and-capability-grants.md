# Autonomy grants and capability grants

Status: **analysis and tests only. Nothing here is wired in.** RFC-SEC-006 is
still *Proposed*. Covers two open items of AIO-170: mapping today's autonomy
grants to the capability grant contract, and proving that contract against
expiry, revocation races, replay and failed lookups.

Compared at: Core `main` 696c16a, Runtime `main` 2f6245a, Data `main` 218379d.

## They are different things. Do not merge them.

| | Autonomy grant (`agr_…`) | Capability grant (`cgr_…`) |
|---|---|---|
| Question | May this agent skip the human gate here? | May this actor do this one thing, to this resource, on this mission? |
| Effect | Removes an approval | Adds a condition; removes nothing |
| Without it | Work still runs, after approval | Work does not run |
| Earned by | Track record | Being issued under a mission authority |
| Scope | Agent × service × tenant × environment | Actor × mission × capability × resource × environment × policy version |
| Lifetime | Until withdrawn | Fixed expiry |

One record doing both jobs would let a good track record create access, or let
an access grant remove a human gate. Each is safe only because it cannot do the
other's job.

## No mapping function, on purpose

A function from an autonomy grant to a capability grant was considered and not
written. An autonomy grant, even with every optional field filled in, says
nothing about five required values:

| Missing | Why it cannot be derived |
|---|---|
| `missionId` | Autonomy is earned across missions and names none |
| `missionAuthorityId` | Same; no authority is recorded behind the grant |
| `resourceRef` | Covers a service, not a record. The contract has no wildcard, so "any" cannot be written |
| `policyVersion` | Not recorded at issue |
| `expiresAt` | There is none, and choosing one is a policy decision |

A function given only the grant would always refuse. One that took the five
values as arguments would be told the scope by its caller, and the autonomy
grant would add only the look of authority.

The values that do line up are not exact either:

- **Capability.** Grants Runtime issues in required-auth mode name a service, not a
  capability.
- **Actor.** Autonomy uses `agentId`; the contract wants the canonical
  `agentUri` when there is one.
- **Environment.** Autonomy has `staging` and `production`, and Runtime uses
  `staging` for everything that is not production. The contract also has
  `development`, so `staging` does not translate one to one.

`tests/policy/autonomy-capability-separation.test.ts` pins the five missing
fields. If that list shrinks, revisit this decision.

**What to do instead.** Issue capability grants from a mission authority, and
keep autonomy as a separate input to the approval step. A command would need
both: scope from the capability grant, then an approval or a waiver of it.

## Gap matrix

"Contract" is `src/contracts/capability-grant.ts` with
`src/policy/capability-grant.ts`. RFC-SEC-006 asks for scope, expiry and
obligations, current revocation and policy at execution, no override of an
explicit deny, idempotent revocation and an audit receipt.

| Topic | Today (autonomy grant) | Contract | Gap | Closes it |
|---|---|---|---|---|
| Capability scope | Service key or capability (Core `src/contracts/autonomy-grant.ts`). Required-auth issuing needs a service (Runtime `src/autonomy-authority.ts`, `resolveGrantScope`) | One exact capability | Different unit; a service resolves to a capability through the catalog | Runtime, when it issues capability grants |
| Resource | None | One exact `resourceRef`, no wildcard | No resource limit | Core: canonical reference format. Runtime: supply it per command |
| Mission | None; mission runs do not use stored grants (Runtime `docs/autonomy-grants.md`) | `missionId` and `missionAuthorityId` | No mission link | Runtime: issue under an authority. Data: store authorities |
| Environment | `staging` or `production`, set by the deployment (Runtime `deploymentAutonomyEnvironment`) | `development`, `staging` or `production`, exact match | Non-production environments are not told apart | Runtime |
| Deny precedence | Permission, tenant and risk denials return before the waiver, and R3 is never waived (Core `src/policy/policy-engine.ts`, `evaluateAutonomy`) | The kernel runs first and its deny is final | None in effect. There is no written deny rule to publish today | Core, if the kernel is adopted |
| Expiry | No expiry field. An `expired` status exists in Core and Data, and nothing sets it (Data `migrations/0007_autonomy_grants.sql`) | Required and exclusive; also goes stale when the policy version changes | No time limit on a waiver | Loo: whether and how long. Then Core field, Data column, Runtime check |
| Replay | A grant is meant for repeated use; no use is recorded | One use per grant and execution | No use record | Data: unique use row. Runtime: mint execution ids and claim |
| Revocation at final dispatch | The active grant is read while authorizing the command (Runtime `src/gateway.ts`, `submitCommand`) and travels with it | Read last in the check, then claimed atomically by the caller | No second look at dispatch | Runtime: claim. Data: the transaction below |
| Issuer | A registered human approver, stored in `metadata.issuedByActorId`; grants without one waive nothing in required-auth mode | **No issuer field**; only the authority it was issued under | Runtime is ahead of the contract here | Core: decide whether to add an issuer |
| Audit receipt | Withdrawing updates the grant's own row (Core fields `revokedAt`, `revokeReason`) | Separate immutable receipt with who, why and when; the first one stands | No separate receipt | Data: append-only receipts. Runtime: write them |

Two gaps run the other way, and matter if the kernel is adopted:

- **Nothing in the new contracts can waive an approval.** With the kernel in
  charge, earned autonomy would stop having any effect until Core defines how it
  counts. That is the safe default, but it changes behaviour.
- **Revoking an autonomy grant only brings the human gate back.** It does not
  stop work. Stopping work is what revoking a capability grant would do.

## What the contract proves, and what it cannot

`evaluateCapabilityGrant` reads. It denies correctly on what it read, but
nothing stops the world changing before the action starts. No pure function can
close that gap, so the caller must.

| Case | Check alone | With an atomic claim |
|---|---|---|
| Expired at the exact instant | Denied | Denied, also when it lapses after the check |
| Revoked before the check | Denied | Denied |
| Revoked between check and dispatch | **Not seen** | Refused |
| Same execution twice, in sequence | Denied | Denied |
| Same execution twice, at once | **Both pass** | One effect |
| Explicit deny in force | Denied before the grant is read | Denied |
| Deny published after the check | **Not seen** until the decision expires | Refused, as a policy version change |
| Any lookup fails | Denied | Denied; a failed claim means no action |
| Two revocations at once | **Two receipts made** | The store keeps the first |

### The claim

Immediately before acting, in **one transaction**:

1. lock the grant row;
2. refuse if a revocation receipt exists;
3. refuse if this execution already used the grant;
4. refuse if the current policy version is not the one decided on;
5. refuse if the store's clock is at or past the decision's `expiresAt`;
6. insert the use, and commit. Act only if the commit succeeded.

Revoking must lock the same row and insert a receipt that is unique per tenant
and grant. Without the shared lock, a database at its usual isolation level can
let both transactions pass, each unable to see the other's uncommitted row. A
unique key on the use stops replay but not a revocation.

The claim is the cut-off. A revocation that commits after it does not recall that
one action; it stops every later one. If the process stops after the claim, the
use is spent and the work needs a new execution id. That is the safe direction.

`tests/policy/grant-store-fixtures.ts` has this store in memory, and two that are
unsafe on purpose: one checks and writes in separate steps, the other only
de-duplicates. The tests show both letting an action through that the safe one
refuses. JavaScript runs one step at a time, so this proves the rule, not a
database. A real store needs the same tests against Postgres with two
connections.

A use is counted per execution id, so a new id is a new use. The enforcement
point must mint the id, and binding the payload is the job of the action
envelope (AIO-169).

## Open decisions

1. Ratify RFC-SEC-006, or change it.
2. Whether autonomy grants should expire or need periodic review, and how often.
3. Whether earned autonomy survives a move to the kernel, and as what.
4. Who may issue and who may revoke a capability grant, and whether the grant
   records its issuer.
5. The canonical resource reference format.
