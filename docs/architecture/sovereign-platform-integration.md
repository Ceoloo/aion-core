# aion-core — sovereign platform integration

Status: Proposed; documentation only.

Core remains the vendor/database-neutral control-plane kernel. Extend existing adapter ports only after inventory and ADR review; do not import Agent OS, Compute, Sentinel or Runtime. Define narrowly scoped execution authorization semantics (audience, command digest, expiry, tenant, capability, budget, revocation) separately from resource admission. A worker result is evidence, not authority. Preserve R0–R3 policy, same-run approval, stable IDs and result/outcome separation. Update canonical contract pins together with Data/Runtime if needed.

Acceptance: denied/pending commands never dispatch, same-run approval resumes once, wrong tenant or expired authority rejected, normalized uncertain completion requires reconciliation; existing unit/integration and pin-lock checks remain green.

## Shared constraints
Proposal only, dependent on [master consolidation PR](https://github.com/Ceoloo/aion-docs/pull/116) and accepted ADR-002/003/016. Runtime is sole governed command ingress; Core owns authorization; Data owns canonical records. Server-derived tenant/actor, scoped permissions, explicit approval for governed side effects, stable correlation, reconciliation on ambiguous completion. Protected data never goes to public inference; external integrations default disabled for protected workloads. No credentials, private implementation details or customer data in public docs. No production activation authorized. Existing revenue proof remains independent. Tests below are required, not passed.
