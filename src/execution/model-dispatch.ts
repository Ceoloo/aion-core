import {
  ModelGenerateRequest,
  ModelGenerateResult,
  ModelProviderReply,
  ModelRouteRequest,
  ModelStreamEvent,
  type ModelCost,
  type ModelErrorCode,
  type ModelRouteDecision,
} from '../contracts/model-routing.js';
import { newRouteDecisionId, type RouteDecisionId } from '../contracts/identifiers.js';
import type { TelemetryRecord } from '../contracts/telemetry.js';
import { ValidationError } from '../errors/index.js';
import type { Clock } from '../observability/clock.js';
import { systemClock } from '../observability/clock.js';
import { routeModel, type RouteModelInput } from '../policy/model-routing.js';
import type { ModelProvider, ModelProviderCall } from '../ports/model-provider.js';
import type { TelemetrySink } from '../ports/telemetry-sink.js';

/**
 * Runs one `model.generate@1` call: route, record the decision, call the
 * backend, record what happened, and route again if that backend failed. Not
 * wired to anything.
 *
 * This is not {@link ExecutionRegistry}, which picks the adapter for an
 * authorized command. This picks the model backend, inside such an adapter.
 *
 * Policy and registry are loaded again for every attempt, so a withdrawn
 * permission takes effect on the next fallback. A decision that cannot be
 * recorded stops the call: the sink's error is thrown before any text is sent.
 */
export interface ModelDispatchDeps {
  loadPolicy(tenantId: string): Promise<unknown>;
  loadRegistry(): Promise<unknown>;
  providers: readonly ModelProvider[];
  telemetry: TelemetrySink;
  /**
   * JSON Schema check. Core has no engine for it, so `structured_output` and
   * `tool_call` are refused when it is missing.
   */
  matchesSchema?: (schema: Record<string, unknown>, value: unknown) => boolean;
  /** Receives `stream` text as it arrives, before the reply has been checked. */
  onDelta?: (text: string) => void;
  clock?: Clock;
  newDecisionId?: () => RouteDecisionId;
}

/** Failures where another backend may still answer. */
const FALL_BACK_ON: ReadonlySet<ModelErrorCode> = new Set([
  'provider_unavailable',
  'timeout',
  'invalid_response',
]);

/** Node fires a longer timer at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

type GoodReply = Extract<ModelProviderReply, { ok: true }>;
type FailedReply = Extract<ModelProviderReply, { ok: false }>;

const failure = (errorCode: FailedReply['errorCode']): FailedReply => ({
  ok: false,
  errorCode,
  costUnits: null,
});

/** The decision on the existing telemetry spine. IDs, codes and numbers only. */
export function modelRouteTelemetry(decision: ModelRouteDecision): TelemetryRecord {
  const denied = decision.backendKind === 'denied';
  return {
    timestamp: decision.decidedAt,
    operation: 'model.route',
    status: denied ? 'denied' : 'ok',
    correlationId: decision.traceId,
    actorId: decision.actorId,
    decision: denied ? 'DENY' : 'ALLOW',
    ...(denied ? {} : { model: decision.model, executor: decision.providerName }),
    metadata: { route: decision },
  };
}

/** What one attempt did. `cost` is left out unless it is verified. */
function callTelemetry(
  route: ModelRouteDecision,
  timestamp: string,
  durationMs: number,
  errorCode: ModelErrorCode | null,
  cost: ModelCost,
  reply: GoodReply | undefined,
): TelemetryRecord {
  const { tokensIn = null, tokensOut = null } = reply ?? {};
  return {
    timestamp,
    operation: 'model.generate',
    status: errorCode === null ? 'ok' : 'failed',
    correlationId: route.traceId,
    actorId: route.actorId,
    model: route.model,
    executor: route.providerName,
    durationMs,
    ...(tokensIn !== null && tokensOut !== null ? { tokenUsage: tokensIn + tokensOut } : {}),
    ...(cost.status === 'verified' && cost.units !== null ? { cost: cost.units } : {}),
    metadata: { decisionId: route.decisionId, errorCode, tokensIn, tokensOut, cost },
  };
}

/** An unreported cost counts as the estimate, because the call may be billed. */
function costOf(route: ModelRouteDecision, reported: number | null): ModelCost {
  const priced = route.estimatedCostUnits !== null;
  return {
    units: reported ?? route.estimatedCostUnits,
    status: priced && reported !== null ? 'verified' : 'unverified',
  };
}

function addCost(a: ModelCost, b: ModelCost): ModelCost {
  return {
    units: a.units === null || b.units === null ? null : a.units + b.units,
    status: a.status === 'verified' && b.status === 'verified' ? 'verified' : 'unverified',
  };
}

const NO_COST: ModelCost = { units: 0, status: 'verified' };

export async function dispatchModelGenerate(
  input: ModelGenerateRequest,
  principal: RouteModelInput['principal'],
  deps: ModelDispatchDeps,
): Promise<ModelGenerateResult> {
  const parsed = ModelGenerateRequest.safeParse(input);
  if (!parsed.success) {
    // First path segment only: a deeper one can be a key from the content.
    throw new ValidationError('invalid model generate request', {
      fields: parsed.error.issues.map((i) => String(i.path[0] ?? i.code)),
    });
  }
  const { system, history, user, outputSchema, tools, ...rest } = parsed.data;
  if ((outputSchema || tools) && !deps.matchesSchema) {
    throw new ValidationError('this operation needs a schema check', {
      operation: rest.operation,
    });
  }
  const request = ModelRouteRequest.parse(rest);
  const clock = deps.clock ?? systemClock;
  const newId = deps.newDecisionId ?? newRouteDecisionId;
  const started = clock.now().getTime();
  const decisions: ModelRouteDecision[] = [];
  let spent = 0;
  let total = NO_COST;
  let lastError: ModelErrorCode = 'route_denied';

  const finish = (
    route: ModelRouteDecision,
    errorCode: ModelErrorCode | null,
    reply?: GoodReply,
  ): ModelGenerateResult =>
    ModelGenerateResult.parse({
      text: errorCode === null ? reply!.text : '',
      ...(errorCode === null ? { structured: reply!.structured } : {}),
      toolCalls: errorCode === null ? (reply!.toolCalls ?? []) : [],
      route,
      tokensIn: reply?.tokensIn ?? null,
      tokensOut: reply?.tokensOut ?? null,
      latencyMs: Math.max(0, clock.now().getTime() - started),
      cost: total,
      ok: errorCode === null,
      errorCode,
    });

  // Ends: each pass either returns or marks one more backend as tried.
  for (;;) {
    const [policy, registry] = await Promise.all([
      attempt(() => deps.loadPolicy(request.tenantId)),
      attempt(() => deps.loadRegistry()),
    ]);
    const route = routeModel({
      request: { ...request, budgetUnits: Math.max(0, request.budgetUnits - spent) },
      principal,
      policy,
      registry,
      priorDecisions: decisions,
      decisionId: newId(),
      now: clock.isoNow(),
    });
    decisions.push(route);
    await deps.telemetry.record(modelRouteTelemetry(route));
    if (route.backendKind === 'denied') return finish(route, lastError);

    const provider = deps.providers.find((p) => p.backendId === route.backendId);
    const attemptStarted = clock.now().getTime();
    let cost = NO_COST;
    let error: ModelErrorCode | null = null;
    let answer: GoodReply | undefined;
    let streamed = false;

    if (!provider || (request.operation === 'stream' && !provider.stream)) {
      error = 'provider_unavailable';
    } else if (provider.backendKind !== route.backendKind) {
      error = 'backend_mismatch';
    } else {
      const call = {
        decisionId: route.decisionId,
        traceId: route.traceId,
        tenantId: route.tenantId,
        inferenceClass: route.inferenceClass,
        operation: route.operation,
        modelRole: route.modelRole,
        model: route.model,
        system,
        history,
        user,
        outputSchema,
        tools,
        maxTokens: request.maxTokens,
        costCeilingUnits: route.costCeilingUnits,
        deadlineAt: route.deadlineAt,
      };
      const remainingMs = Date.parse(route.deadlineAt) - clock.now().getTime();
      const reply = await callProvider(provider, call, remainingMs, (text) => {
        streamed = true;
        deps.onDelta?.(text);
      });
      cost = costOf(route, reply.costUnits);
      if (!reply.ok) {
        error = reply.errorCode;
      } else {
        answer = reply;
        if (reply.costUnits !== null && reply.costUnits > route.costCeilingUnits) {
          error = 'cost_ceiling_exceeded';
        } else if (!fitsRequest(reply, { outputSchema, tools }, deps.matchesSchema)) {
          error = 'invalid_response';
        }
      }
    }

    total = addCost(total, cost);
    await deps.telemetry.record(
      callTelemetry(
        route,
        clock.isoNow(),
        Math.max(0, clock.now().getTime() - attemptStarted),
        error,
        cost,
        answer,
      ),
    );
    // Once text has been shown, another backend would answer on top of it.
    if (error === null || streamed || !FALL_BACK_ON.has(error)) {
      return finish(route, error, answer);
    }
    lastError = error;
    spent += cost.units ?? 0;
  }
}

async function attempt(load: () => Promise<unknown>): Promise<unknown> {
  try {
    return await load();
  } catch {
    return null;
  }
}

/** Did the model answer what was asked, using only what it was offered? */
function fitsRequest(
  reply: GoodReply,
  asked: Pick<ModelGenerateRequest, 'outputSchema' | 'tools'>,
  matchesSchema: ModelDispatchDeps['matchesSchema'],
): boolean {
  try {
    if (asked.outputSchema && matchesSchema?.(asked.outputSchema, reply.structured) !== true) {
      return false;
    }
    return (reply.toolCalls ?? []).every((call) => {
      const tool = asked.tools?.find((t) => t.name === call.name);
      return tool !== undefined && matchesSchema?.(tool.inputSchema, call.arguments) === true;
    });
  } catch {
    return false;
  }
}

/** One attempt, stopped at the deadline. It never throws. */
async function callProvider(
  provider: ModelProvider,
  call: Omit<ModelProviderCall, 'signal'>,
  remainingMs: number,
  onDelta: (text: string) => void,
): Promise<ModelProviderReply> {
  if (!(remainingMs > 0)) return { ...failure('timeout'), costUnits: 0 };
  const controller = new AbortController();
  const { signal } = controller;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<ModelProviderReply>((resolve) => {
    timer = setTimeout(
      () => {
        controller.abort();
        resolve(failure('timeout'));
      },
      Math.min(remainingMs, MAX_TIMER_MS),
    );
  });
  const run = async (): Promise<ModelProviderReply> => {
    try {
      const reply =
        call.operation === 'stream'
          ? await readStream(provider.stream!({ ...call, signal }), signal, onDelta)
          : await provider.generate({ ...call, signal });
      const checked = ModelProviderReply.safeParse(reply);
      return checked.success ? checked.data : failure('invalid_response');
    } catch {
      // The message is dropped: an upstream error can quote the prompt.
      return failure('provider_unavailable');
    }
  };
  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function readStream(
  events: AsyncIterable<unknown>,
  signal: AbortSignal,
  onDelta: (text: string) => void,
): Promise<ModelProviderReply> {
  let text = '';
  for await (const raw of events) {
    if (signal.aborted) return failure('timeout');
    const event = ModelStreamEvent.safeParse(raw);
    if (!event.success) return failure('invalid_response');
    if (event.data.type === 'done') {
      const { reply } = event.data;
      // What was shown and what is returned must be the same text.
      return reply.ok && reply.text !== text ? failure('invalid_response') : reply;
    }
    text += event.data.text;
    onDelta(event.data.text);
  }
  return failure('invalid_response');
}
