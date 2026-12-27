# Model routing (`model.generate@1`)

Linear AIO-150. **Nothing here is switched on.** No caller uses it, and Core
contains no model client.

It implements the types in
[ADR-017](https://github.com/Ceoloo/aion-docs/blob/main/adr/ADR-017-sovereign-model-router.md)
and its
[architecture page](https://github.com/Ceoloo/aion-docs/blob/main/architecture/sovereign-model-router.md).
Those are binding. RFC-001 is a proposal. Who calls models today is in
[model-call-inventory.md](model-call-inventory.md).

## What is here

| Part | File |
|---|---|
| Request, decision, result, registry and policy types | `src/contracts/model-routing.ts` |
| The routing function, pure and deterministic | `src/policy/model-routing.ts` |
| Route, record, call, and route again on failure | `src/execution/model-dispatch.ts` |
| The provider port | `src/ports/model-provider.ts` |
| An in-memory fake, local or public | `src/adapters/in-memory-model-provider.ts` |

It does not replace `ExecutionRegistry`, which picks the adapter for an
authorized command by capability. Model routing happens inside such an adapter
and picks the backend. Neither calls the other.

## What a caller can ask for

| `operation` | Extra input | What comes back |
|---|---|---|
| `generate` | none | text |
| `structured_output` | `outputSchema` | a value that passed the schema check |
| `tool_call` | `tools` | proposed calls, only to tools that were offered |
| `stream` | none | text through `onDelta`, then the whole |

- ADR-017 says v1 does not need streams or tool calls. AIO-16 asks for them, so
  the types are here. A backend lists the operations it supports, and none has to
  support more than `generate`.
- Core has no JSON Schema engine. The caller passes in `matchesSchema`. Without
  it, structured output and tool calls are refused.
- Core never runs a proposed tool call. Each one needs its own `PolicyEngine`
  decision.
- Streamed text is shown before the reply is checked. After the first piece there
  is no fallback, and a result with `ok: false` means the caller should discard
  what was shown.
- `modelRole` is `planner`, `executor` or `assessor` (AIO-155). It is recorded and
  changes no permission. Nothing yet requires an assessor to use a different
  model from the executor.

## Rules

- **Default deny.** No policy, a policy for another tenant, an unlisted
  capability or an unusable registry all give a denied decision.
- **`proprietary`** goes to `local`, then `aion_private`, then `deterministic` if
  the rule allows it. It never goes to `public_frontier`. The decision type
  itself rejects that combination.
- **`non_proprietary`** must be shown, not just claimed: an approved scrub profile
  and a statement that no proprietary context is attached. Without both it is
  `unknown`. It still prefers local, and needs an allowlisted public provider. The
  decision records which scrub profile was accepted.
- **`unknown`**, missing or misspelled is denied.
- **Fallback** is a new decision with every rule applied again. A call that was
  `proprietary` cannot be relabelled later in the same trace. A public fallback
  also needs `allowPublicFallback`, which is off by default. Passing over a
  capable private backend because it is slow or over budget counts as a fallback.
- **Tenants.** The request, signed-in principal, policy and every piece of
  attached context must share one tenant. A backend lists the tenants it serves.
- **Budget** is the lower of the request budget and the policy cap. Failed
  attempts count against it. An unpriced backend is denied unless the rule sets
  `allowUnpriced`, and a public one is always denied. A failed unpriced attempt
  with no reported cost cannot be counted.
- **Cost** is in abstract units and is never money. It is `verified` only when the
  backend reported a figure and has a price in the registry. Otherwise it is
  `unverified`, and the telemetry `cost` field is left empty.
- **Deadline** is checked on every attempt. A call still running then is aborted.
- **Records** hold IDs, codes and numbers: one for each decision and one for each
  attempt. If the decision cannot be recorded, no provider is called. If the
  attempt cannot be recorded, the call throws and the answer is lost.

The router does not authorize work. `PolicyEngine` must have allowed the action
first.

## What the caller must get right

- Take `principal` from the verified credential, not from the request body.
- Pass every earlier decision for the trace. The function is pure, so it cannot
  know about one that is left out. A stored record, keyed by `traceId`, has to
  back this up.
- State the class and the context owners honestly. Core does not read the prompt.
- Count `inputTokens` with the real tokenizer, or round up.

## How existing code maps to it

**Runtime PR 89** (draft, local model for IAN) and PR 86 share `askAgent`:

| There | Here |
|---|---|
| agent `id`, `tenantIds`, `model` | `backendId`, `tenantIds`, `model` in the registry |
| kind `local-model` | `backendKind: 'local'` |
| other kinds, such as `hermes` or `custom` | Not decided. They may pass text on, so a local address alone does not make them `local` |
| `system`, then up to 20 turns | `system`, `history`, `user` |
| `timeoutMs` | `deadlineAt` and `signal` |
| `unreachable`, `refused`, `timeout`, `unusable` | `provider_unavailable`, `provider_refused`, `timeout`, `invalid_response` |
| returns text only | Tokens and cost are `null`, so cost is `unverified` |

It has no output token limit, inference class, budget or recorded decision. Those
would be added when it moves behind the port. Its sign-in, tenant and address
checks stay where they are.

**The `aion-products` spike** (`LlmProvider`, `safeGenerate`):

| There | Here |
|---|---|
| `complete(system, user, maxTokens, model)` | `generate`, same fields |
| `effort` | No equivalent. An adapter setting |
| `provider`, `model`, `tokensIn`, `tokensOut`, `latencyMs` | Same meaning, on the route and result |
| `costUnits` from OpenRouter | That figure is in the vendor's units. Convert it, or report `null` |
| `errorCode`, cut from the error message | A listed code. The message is dropped |
| Provider chosen by environment | Chosen by policy and registry |
| Falls back to deterministic code | A `deterministic` backend, if the rule allows it |

## Where the real adapters go

Not in Core, which holds no provider SDK and makes no network call.

| Adapter | Home | Notes |
|---|---|---|
| Local model | A product, or a Runtime-hosted package for local models only | ADR-017 leaves this choice open. Runtime PRs 86 and 89 already have a local-only client worth reusing |
| Public gateway, such as OpenRouter | A product adapter, with egress decided by the Restricted External Gateway in Runtime (ADR-018) | `aion-products` has a client to adapt |

Every adapter must pass these before it is registered:

1. `backendKind` is a constant in the adapter's code, not configuration.
2. It stops at `maxTokens` and `costCeilingUnits`, and when `signal` aborts. The
   dispatcher stops waiting at the deadline, but only the adapter can close the
   connection.
3. It makes one attempt. No retry elsewhere and no provider-side model fallback.
4. It returns a listed error code. It never returns or logs an upstream message,
   the prompt, the answer or a key.
5. It reports tokens and cost, or `null` when unknown.
6. Its tests run without a key or a network.

A local adapter must also check the address it actually connects to, refuse
redirects, and need no internet access.

A public adapter must also:

- refuse any class but `non_proprietary` before opening a connection;
- get an allow from the Restricted External Gateway for each call, recorded for
  audit. Its Core types (`OutboundPolicyRequest`, `OutboundPolicyDecision`) do
  not exist yet, so no public adapter can be finished before they do;
- turn off provider logging and training on the content, where offered.

## Where the sources disagree

| Point | RFC-001 (proposed) | ADR-017, ADR-018 (binding) | Here |
|---|---|---|---|
| Public inference | Allowed when authorized | Only for `non_proprietary`. Authorization does not change that | ADR |
| Gateway | One central Intelligence Gateway | A policy layer in Runtime, not a second service. Router host undecided | Left open |
| Sensitivity | A free "sensitivity" input | Three named classes | ADR |
| `unknown` | Not covered | Reclassify, or treat as proprietary | Denied, so the caller must reclassify |
| Capability names | Not covered | Examples `summarize`, `reason.over_context` | Core's existing format, `domain.action`, which rejects both examples |

## Still to do

Local and public adapters, the Runtime host, stored decisions, Sentinel
authorization, real policies and budgets, and moving each caller in the
inventory. None of it is started here.
