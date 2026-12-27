# Sentinel action contracts

Status: **foundation only. Nothing here is wired in.** The gateway,
`ApprovalGate`, `PolicyEngine` and every adapter behave exactly as before.
RFC-SEC-005, 007, 008 and 010 in `aion-docs` are still *Proposed*; this code
does not ratify them. It builds on
[sentinel-authority-contracts.md](sentinel-authority-contracts.md), whose shared
rules (injected clock and lookups, deny on anything missing, exclusive expiry,
exact matching, fixed reason text) apply here too.

| Issue | RFC | Contract (`src/contracts/`) | Behaviour |
|---|---|---|---|
| AIO-169 Action Envelope | 005 | `canonical-json.ts`, `governed-action.ts` | `issueGovernedActionEnvelope`, `verifyGovernedAction` |
| AIO-172 Approval | 008 | `approval-binding.ts` | `consumeActionApproval`, `createMissionApprovalVerifier` |
| AIO-171 Evidence Ledger | 007 | `evidence-ledger.ts` | `checkEvidenceTrail` |
| AIO-174 Secret Broker | 010 | `secret-broker.ts` | `SecretBroker` port, `InMemorySecretBroker` (synthetic, tests only) |

## How they fit together

```text
GovernedAction ──hash──► ApprovalBinding ◄── votes
      │                        │
      │   identity, mission, grant, policy checks
      ▼                        ▼
issue envelope ──► verify envelope ──► consume approval ──► broker.use / execute
                                                                  │
      every stage writes one EvidenceLedgerRecord ◄───────────────┘
```

An approval binds the action, not the envelope, because it is given first. A
valid envelope is not an authorization decision: the issuer must already have
run the other checks.

## Canonical serialisation

The rules are in `canonical-json.ts`. In short: RFC 8785 (JCS) with a narrower
input domain. Keys sort by UTF-16 code unit, there is no whitespace, numbers use
the shortest ECMAScript form, output is UTF-8. Anything JSON would drop or
coerce is refused, not repaired: `undefined`, dates, non-finite numbers, unsafe
integers, lone surrogates. Send large integers as strings.

Every hash and signature covers `<domain tag> LF <canonical JSON>`:

| Tag | Covers |
|---|---|
| `aion.action-payload.v1` | the payload |
| `aion.governed-action.v1` | the action, including `payloadHash` |
| `aion.governed-action-envelope.v1` | every envelope field except `signature` |
| `aion.approval-binding.v1` | the approval terms |
| `aion.mission-authority.v1` | a mission authority record |
| `aion.evidence-record.v1` | a ledger record |

Hashes are lower-case SHA-256 hex. Core picks no signature algorithm: it belongs
to the key, so an envelope cannot ask for a weaker one.

**Keys.** Retire a key and envelopes issued before that moment still work until
they expire. Revoke a key and everything it signed is refused, because whoever
holds a stolen key also chooses `issuedAt`.

## Mapping to existing contracts

| RFC term | Existing contract | Mapping |
|---|---|---|
| Payload | `Command.payload` | `commandActionPayload` also covers command name, tool and service, since swapping one changes the effect |
| Action | `Command`, `ApprovalRequest.command` | `governedActionFromCommand`; resource, environment and policy version are supplied separately |
| Approval | `ApprovalRequest` | Kept. `ApprovalBinding` shares its `approvalId` and adds hash, quorum, use limit and policy version |
| Approver count | `KernelObligation` | `approversRequiredBy`; a binding may ask for more approvers than policy, never fewer |
| Mission approval | `MissionAuthorityDeps.verifyApproval` | `createMissionApprovalVerifier` returns exactly that function |
| Evidence pack | `AgentSecurityEvidence` | Kept as the finished pack; a result record points at its `evidenceId` |
| Evidence environment | `dev` / `staging` / `prod` / `ci` | The ledger uses `RegistryEnvironment`; `ci` has no counterpart there |
| Trace id | `CorrelationId` | Same thing; `executionTraceRef` is the pointer to the audit events |
| Result hash | `hashExternalResult` | Kept, and equal to an untagged canonical hash for every accepted value |
| Secret reference | `HarnessEnvRef.from` | Same `vault:<key>` form |

**Gap in today's path.** `PolicyEngine` binds an approval to its id, tenant,
execution, expiry and single use, but not to a payload hash, and tenant,
execution and expiry are only checked when present. The approved command is
stored whole, so resuming *that* command is safe; nothing compares a
*resubmitted* payload with it. This PR adds the means to and changes nothing.

## Approval rules

- Any change to the terms changes the hash and voids every vote.
- Only humans vote, one rejection stops it, and one person counts once.
- The requester and the actor cannot approve, unless policy and binding both
  allow it. For a mission, the sponsor and agent never can.
- `maxUses` is 1 or an explicit number up to 100, for the identical action.
- A mission approval is standing, not consumed: the mission check reads it for
  every action. The authority's hash, the policy version and the expiry bound it.

## What AION Data would need for the ledger

No migration is proposed here. Durable storage would need:

1. An append-only table with a unique `(tenant_id, record_id)`, no update or
   delete for the application role, and row-level tenant isolation.
2. Indexes for the trail key: tenant, mission, action, execution, trace.
3. A retention job per class, with legal hold overriding deletion, and a record
   of what was deleted. Durations are not decided.
4. Read access that is itself logged.
5. Signed checkpoints: periodically sign the count and a digest of
   `hashEvidenceRecord` values, and store the signature where the table's writer
   cannot change it.

**Hash chaining alone is not immutability.** Anyone who can rewrite the table can
recompute the chain. Item 5, or write-once storage, is what makes tampering
visible. `checkEvidenceTrail` finds gaps in what it is given, not records lost
without trace.

Records hold ids, codes and hashes; there is no free-text field. The schema
cannot tell that a well-formed reference is itself a secret or a person's email,
and hashes of guessable payloads can be reversed by guessing. Writers must send
opaque ids, and hashes are not anonymisation.

## What the caller must still provide

- **Keys and signatures**, through `EnvelopeSigner` and `EnvelopeVerifier`.
- **Atomic claims.** The nonce store and the approval use counter must be
  durable, shared and atomic. In-memory versions exist only in the tests.
- **Order.** Verify the envelope, then consume the approval, then execute. If
  the process stops in between, the envelope or approval is spent and a new one
  is needed; that is the safe direction.
- **The returned payload.** Execute `payload` from the check, not the original.
- **Authenticated votes**, and one canonical reference per person. Two
  references for one human would count as two approvers.
- **A real vault.** The reference broker's output check catches the secret as
  plain, URL-encoded or hex text. It cannot catch every encoding, so operations
  must be trusted code. Backend evaluation is still open.

## Open decisions

1. Ratify the RFCs, or change them.
2. Signature algorithm, key service, rotation schedule, envelope lifetime. There
   is no clock-skew allowance today.
3. Quorum sizes, who may approve, and whether self-approval is ever allowed.
4. Whether mission approvals may be standing, and the reuse ceiling (100 here).
5. Retention periods, deletion, access and the checkpoint design.
6. The secret backend and the maximum credential lifetime.
