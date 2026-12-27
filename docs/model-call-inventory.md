# Model call inventory

Linear AIO-150, RFC-001 gate 1. Read on 2026-12-27.

This page lists every place found in the readable AION code that sends a request
to a model, or to a service that runs one. It is a reading of source code at the
commits named below. It does not say what is deployed or which keys are set.

"Data class" uses the ADR-017 names. It is what the call *may* carry, judged from
what the code puts in the request.

## Summary

- Ten call sites on default branches can reach a model provider or a harness
  that drives one. An eleventh is an unused scaffold. Two open pull requests add one
  more, shared by two callers.
- None goes through a model gateway, and none carries an inference class or
  records a route decision. No such gateway exists yet.
- The Revenue Copilot is the main proprietary caller. With a Runtime URL set it
  sends the task to Runtime and does not call a provider. Staging and production
  refuse to start without that URL unless an override for packaging checks is set.
  Without a URL, it calls a provider directly if a key is set.
- `aion-core`, `aion-data` and `AION-SENTINEL` make no model calls.

## Call sites on default branches

| # | Repo @ commit | Location | Provider | May carry | Through a gateway? |
|---|---|---|---|---|---|
| 1 | `aion-products` @ `568211d` | `src/platform/provider-adapter.ts:33` | Anthropic, vendor SDK | `proprietary`: live call turns, deal state, CRM context | No. Core policy runs in process first, then the provider is called directly |
| 2 | `aion-products` @ `568211d` | `src/platform/providers/openrouter.ts:58` | OpenRouter, HTTP | `proprietary`: same as 1 | No. Same as 1 |
| 3 | `aion-runtime` @ `2f6245a` | `src/ghl-live-capability-proof.ts:170` | OpenRouter, HTTP | `non_proprietary` as written: one fixed sample lead. Unlabelled, so `unknown` under ADR-017 | No. A manual proof script, outside the served API |
| 4 | `aion-runtime` @ `2f6245a` | `src/adapters/harness/uhp-harness-provider.ts:213` | A harness router, which picks the model | `proprietary`: the task text plus context and file references | Partly. Runtime policy and approval run first. No inference class is checked. Off unless enabled |
| 5 | `AION-Launchpad-` @ `37989e8` | `server.ts:197` | Google Gemini, vendor SDK | `unknown`: a visitor's goal, skills and assets | No |
| 6 | `AION-Launchpad-` @ `37989e8` | `server.ts:372` | Google Gemini, vendor SDK | `unknown`: a user's project plan | No |
| 7 | `AION-Launchpad-` @ `37989e8` | `server.ts:509` | Google Gemini, vendor SDK | `unknown`: a product draft | No |
| 8 | `AION-Launchpad-` @ `37989e8` | `server.ts:593` | Google Gemini, vendor SDK | `unknown`: a launch draft | No |
| 9 | `AION-Launchpad-` @ `37989e8` | `server.ts:641` | Google Gemini, vendor SDK | `unknown`: a section of a user's draft | No |
| 10 | `AION-Opportunity-Builder` @ `31748ca` | `server.ts:361` | Google Gemini, vendor SDK | `proprietary`: a prospect's first name and questionnaire answers | No |
| 11 | `aion-action-engine` @ `101f9c5` | `packages/decision-engine/src/providers/typesafe.ts:100` | TypeSafe Jev, HTTP | `proprietary`: decision features | No. Scaffold: refuses without a key, and only tests construct it |

Who reaches 1 and 2 in `aion-products`:

- `AION_LLM_PROVIDER` picks the provider. If it is not set, the key that is
  present decides, and OpenRouter wins when both are. See `detectProvider` in
  `src/platform/provider-adapter.ts`, and used at
  `src/platform/revenue-execution-adapter.ts:68`.
- Six engines build prompts: context, extraction, stage, signals, objection and
  next best action, all under `src/engines/`.
- A failed call falls back to deterministic code, not to another provider.
- The Runtime branch is `src/platform/shared-execution.ts` (`run`). The refusal
  to start without a URL is in `src/platform/runtime-client.ts:265`.

`aion-infra` @ `91aa7aa` makes no call itself. Its optional Copilot service
requires an OpenRouter key, in `providers/vps/docker-compose.yml:120`. The code
path above does not need that key when a Runtime URL is set.

## Open pull requests in `aion-runtime`

Neither is merged. Both are off unless an operator enables them.

| PR @ commit | Location | Provider | May carry | Through a gateway? |
|---|---|---|---|---|
| 86 @ `b5ad514` | `src/label/label-gateway.ts:186`, through `src/label/label-agents.ts:100` | Whatever OpenAI-style agent an operator connects at a local or private address | `proprietary`: release plans and artist names. Agreements, money and free-text notes are left out | Runtime route with sign-in, tenant check and local-address check |
| 89 @ `293a11e` | `src/ian/ian-gateway.ts:58`, through `src/label/label-agents.ts:100` | Same | `proprietary`: whatever the caller puts in the question | Same |

Both match ADR-017 on where data may go: there is no public path and no fallback.
They differ from the contract in three ways: no inference class is stated, no
route decision is recorded, and no budget is set. The address check cannot tell
whether a connected agent passes the text on. The operator states that it does
not.

## Core's capability routing is not model routing

`ExecutionRegistry` in `aion-core` picks the first adapter that can run an
authorized command. It does not know about models, inference classes or cost, and
is not counted above.

## Model seams that make no call

- `aion-action-engine` @ `101f9c5`, `packages/decision-engine/src/providers/llm.ts`:
  takes a model client from its caller. Only tests construct it.
- `AION-Wealth-OS` @ `3c0ab8e`, `src/lib/ai/adapter.ts`: the provider call is
  not written. It always returns "disabled".
- `aion-core` @ `696c16a`, `src/ports/harness-execution-provider.ts`: a port, with
  an in-memory fake.

## Coverage

Read in full for provider names, SDK imports and outbound calls: the repos above,
`aion-data` @ `218379d`, and `AION-SENTINEL` @ `bfcff38`.

Contain only a README: `aion-forge`, `AION-Agent-OS`, `aion-workspace`,
`aion-security`, `aion-growth-funnel`, `AION-SENTINEL`. `aion-desks` @ `2682aca`
has code but no model calls.

**Not covered:** private repos, which are left out of this public page, any other
repo not named here, other branches and pull requests, automation built in
outside tools, and coding agents used by people. Treat a clean result as "none
found in what was read".
