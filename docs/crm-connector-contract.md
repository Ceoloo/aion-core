# CRM connector contract (AIO-143)

- Contract: [`src/contracts/crm-connector.ts`](../src/contracts/crm-connector.ts)
- Port: [`src/ports/crm-connector.ts`](../src/ports/crm-connector.ts)
- Reference connector and conformance suite: [`src/testing/`](../src/testing)

**Status: contract only.** No runtime path uses it, no adapter implements it, and
it stores nothing. ADR-020 (canonical CRM domain) is still *proposed*. This
contract follows its draft where the two meet, and does not ratify it.

## Who owns what

AION owns what a customer, lead, opportunity and activity mean. A CRM product is
an optional connector. Twenty is one possible adapter: not part of Core, and not
needed for a release. A tenant with no connector is a normal state.

A canonical record has an AION id, a tenant, a version, a data class, provenance
and a list of external references. Provider ids appear only in those references.

## Rules

| Area | Rule |
|---|---|
| Tenant | Every request, change, cursor, conflict, reference and audit event carries `tenantId`. One connector instance serves one tenant's one workspace. Another tenant's record id is `NOT_FOUND`, so its existence is not revealed. |
| Capabilities | The descriptor lists operations, writable fields, writable links and searchable fields per kind. Anything else is refused before a provider call. A connector that writes must also support `reconcile_write`. |
| Sync | Changes arrive in pages with an opaque cursor. Store the cursor only after the page is durably handled. A stale cursor is refused with `CURSOR_STALE`; the caller decides on a full read. |
| Duplicates | `deliveryId` is the same on every redelivery. `crmDeliveryKey` scopes it by tenant and connection. Durable uniqueness belongs to AION Data. |
| Conflicts | Per-field policy: `hold_for_review` (the default), `keep_aion`, or `accept_provider`. There is no last-write-wins. `accept_provider` still records the AION value when AION had its own unsynced edit. A provider delete never deletes the AION record. |
| Writes | An update or delete must name the provider version AION last saw. The same idempotency key is one write. |
| Unknown outcome | A lost response is `unknown`. The only next step is `reconcileWrite`; only a confirmed `not_applied` allows a retry. |
| Credentials | A reference such as `vault:crm/tenant/connection`. Values that look like a secret are rejected, and errors do not repeat them. The check is a detector, not proof that no secret is present. |
| Data class | Must match between record and connection. Non-production data into production is `SYNTHETIC_TO_PRODUCTION_DENIED`, the code Runtime already uses. |
| Audit | Events name fields and never carry their values. Conflict records do hold values, so they are personal data and belong in a store with retention and erasure. |

### Disconnect

| Stops at once | Kept | Not done by disconnect |
|---|---|---|
| Reads, searches, sync, writes and reconciliation. Old cursors stop working. | Canonical records and AION ids; external references, closed with a date and reason; provenance; conflicts; audit. | Deleting anything in the provider. Erasure is a separate governed action. |

The receipt says whether the credential was revoked or still has to be, and lists
writes that were still unknown. Connecting again creates a new connection.

## Proving an adapter

```ts
import { crmConnectorConformanceCases } from '@aion/core/testing';

for (const testCase of crmConnectorConformanceCases(harness)) {
  test(`${testCase.id} ${testCase.title}`, () => testCase.run());
}
```

`harness` drives the adapter's fake provider (see `CrmConformanceHarness`). The
suite needs no test runner of its own. A case returns `not_applicable` when the
connector does not declare what the case needs; show that in the test output.
`@aion/core/testing` is a separate entry point. The main one does not load it.

## From today's Runtime backend to this contract

Runtime's port is `CrmBackend` in `aion-runtime/src/adapters/crm/types.ts`. This
is from reading the code, not from running it.

| Runtime today | This contract | What a later adapter PR must do |
|---|---|---|
| `execute({ action, payload })` with a free-form payload | Typed `read`, `search`, `pullChanges`, `write`, `reconcileWrite`, `disconnect` | Map each action; reject unknown payload fields. |
| `contact.read`, `contact.search` | `customer` `read`, `search` | Map person and company objects to `partyType`. Declare which fields can be searched. |
| `contact.update`, `contact.enrich` (creates when no id is given) | `customer` `create` or `update` | Choose explicitly. Never fall back from update to create. Send `expectedExternalVersion`. |
| `opportunity.*`, with `value` as a plain number | `opportunity`, with `value: { amountMinor, currency }` | Convert with a real currency. If the provider gives none, leave the value out. |
| `note.create`, `task.create` | `activity` `create` with a link | Creating the note and linking it are two calls. If the second fails, report `unknown`, and make `reconcileWrite` find the unlinked note. |
| `pipeline.read` (the Twenty backend returns a built-in list) | No equivalent | Keep it outside this contract, or add it on purpose. A built-in list must not be presented as provider data. |
| `conversation.*`, `appointment.*`, `message.*` | No equivalent; `activity` only records that something happened | Leave sending and booking on their own governed capabilities. |
| No lead action | `lead` | Declare `lead` only if the provider has it. |
| No change feed | `pullChanges` | Add polling, or turn events into `CrmInboundChange`. Webhook signature checks are not covered here. |
| Unsupported action returns an error code | `CAPABILITY_UNSUPPORTED` from the descriptor | Publish a descriptor per provider and run `preflightCrmRequest` first. |
| `retryable: true` when the HTTP call throws (`GHL_LIVE_ERROR`, `TWENTY_LIVE_ERROR`) | `unknown` | For a write, a dropped connection is an unknown outcome. Neither code is in Runtime's ambiguous-write set today, so the write can be repeated. Twenty HTTP 5xx has the same gap. |
| Ambiguous writes stored as `failed` with `metadata.ambiguousWrite` | `crmWriteLedgerEntry` writes the same shape | Add a governed way to settle the entry after reconciliation. |
| `idempotencyKey` checked against the ledger, not sent to the provider | Same key, plus `IDEMPOTENCY_KEY_REUSED` when the content differs | Store `crmWriteFingerprint` with the key. |
| One connection from environment variables | `CrmConnection` per tenant, holding a credential reference | Resolve the reference in the composition root. Check the tenant against the connection, not only the request. |
| Side-effect `provider` defaults to `ghl` | `connectorKey` | Always pass `provider`. |
| Synthetic-data guard in the CRM adapter | `dataClass` on every record and connection | Keep the existing guard as a second check. |

Every adapter PR must also pass the conformance suite against a fake provider, and
pin the provider version it was tested on in `providerVersion`.

## Open decisions

1. **Record ids.** The ADR-020 draft uses `cust_…`; the open canonical-entity PR
   (#36) uses `cus_…`. This contract accepts any AION-style prefix.
2. **Contacts and companies.** ADR-020 and the native CRM keep them separate. AIO-143
   names four kinds, so both are `customer` with a `partyType` here.
3. **Opportunity without a customer.** Allowed here, as in the native CRM. #36
   requires a customer.
4. **Which fields a provider may own.** No field policy ships; every field is held
   for review until one is approved.
5. **Twenty's role.** ADR-019 calls Twenty the primary workspace. AIO-143 calls it
   optional. Both work with this contract.
