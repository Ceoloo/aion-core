import type { ExecutionAdapter, ExecutionRequest } from '../execution/execution-adapter.js';
import type { ExecutionResult } from '../contracts/result.js';
import type { Command } from '../contracts/command.js';
import { AgentHandoff } from '../contracts/agent-handoff.js';
import type { Clock } from '../observability/clock.js';
import { systemClock } from '../observability/clock.js';
import type {
  HarnessExecutionProvider,
  HarnessId,
  HarnessRunRequest,
  HarnessRunResult,
} from '../ports/harness-execution-provider.js';

/**
 * Bridges a {@link HarnessExecutionProvider} to the control plane's
 * {@link ExecutionAdapter} (ADR-011). This is how a harness (Codex, Claude Code,
 * a UHP/HarnessRouter backend) becomes a normal execution target: the
 * Orchestrator authorizes a command through the PolicyEngine, then dispatches it
 * here like any other adapter. The adapter never authorizes — it only executes
 * work that policy already cleared — and it fails **closed**: an unresolved or
 * unsupported harness, or a thrown provider error, becomes a first-class
 * `failed` {@link ExecutionResult}, never a silent success.
 */
export interface HarnessExecutionAdapterOptions {
  /** Adapter name (also the executor prefix). Default "harness". */
  name?: string;
  clock?: Clock;
  /**
   * Resolve which harness a command targets. Default: `metadata.harnessId` only
   * (no `toolId` fallback — see {@link defaultResolveHarnessId}). Override to
   * route by capability, risk, tenant, or an experiment (the ExperimentProvider
   * pattern) — selection is not authority.
   */
  resolveHarnessId?: (request: ExecutionRequest) => HarnessId | undefined;
}

export class HarnessExecutionAdapter implements ExecutionAdapter {
  readonly name: string;
  private readonly clock: Clock;
  private readonly resolveHarnessId: (request: ExecutionRequest) => HarnessId | undefined;

  constructor(
    private readonly provider: HarnessExecutionProvider,
    options: HarnessExecutionAdapterOptions = {},
  ) {
    this.name = options.name ?? 'harness';
    this.clock = options.clock ?? systemClock;
    this.resolveHarnessId = options.resolveHarnessId ?? defaultResolveHarnessId;
  }

  /** Handle any request we can resolve a harness id for; support is checked in execute. */
  canHandle(request: ExecutionRequest): boolean {
    return this.resolveHarnessId(request) !== undefined;
  }

  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    // Measure timestamps AND duration from the one injected clock, so they stay
    // consistent (and deterministic under a ManualClock).
    const started = this.clock.now();
    const finish = (result: Omit<ExecutionResult, 'startedAt' | 'completedAt' | 'durationMs'>): ExecutionResult => {
      const completed = this.clock.now();
      return {
        ...result,
        startedAt: started.toISOString(),
        completedAt: completed.toISOString(),
        durationMs: Math.max(0, completed.getTime() - started.getTime()),
      };
    };

    const harnessId = this.resolveHarnessId(request);
    if (!harnessId) {
      return finish({
        status: 'failed',
        executor: this.name,
        error: {
          code: 'HARNESS_UNRESOLVED',
          message: 'no harnessId on the command (metadata.harnessId or toolId)',
          retryable: false,
        },
        cost: { units: 0 },
        metadata: {},
      });
    }

    const model = stringMeta(request.command, 'model');
    const sessionId = stringMeta(request.command, 'sessionId');
    const handoff = handoffFrom(request.command);
    const fileRefs = handoff?.artifactRefs.map((artifact) => artifact.ref);
    // Budget: the authorized actor's costBudget is the ceiling, NOT the
    // caller-supplied metadata (which the policy path does not validate). Clamp
    // to it, and default to it when metadata omits a budget, so a budgeted agent
    // can never dispatch an unbounded or over-ceiling run.
    const budgetUnits = effectiveBudget(
      numberMeta(request.command, 'budgetUnits'),
      actorCostBudget(request.command),
    );
    const contextReference =
      request.contextReference ??
      (handoff ? `handoff:${handoff.handoffId}` : undefined);
    const runRequest: HarnessRunRequest = {
      harnessId,
      input: harnessInput(request.command, handoff),
      riskLevel: request.riskLevel,
      runId: request.runId,
      requestId: request.requestId,
      // Stable de-dup key so a retry after an indeterminate outcome does not
      // re-run side effects; the requestId is stable per authorized request.
      idempotencyKey: request.requestId,
      ...(contextReference !== undefined ? { contextReference } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(fileRefs !== undefined && fileRefs.length > 0 ? { fileRefs } : {}),
      ...(budgetUnits !== undefined ? { budgetUnits } : {}),
    };

    let run: HarnessRunResult;
    try {
      run = await this.provider.run(runRequest);
    } catch (err) {
      // Fail closed: a thrown provider error is a visible failed execution.
      return finish({
        status: 'failed',
        executor: `${this.name}:${harnessId}`,
        error: {
          code: 'HARNESS_EXCEPTION',
          message: 'harness provider threw; reconcile before resubmission',
          retryable: false,
        },
        cost: { units: 0 },
        metadata: { harnessId, indeterminate: true, idempotencyKey: request.requestId },
      });
    }

    const metadata: Record<string, unknown> = { harnessId: run.harnessId };
    if (run.sessionId !== undefined) metadata.sessionId = run.sessionId;
    if (run.transcriptRef !== undefined) metadata.transcriptRef = run.transcriptRef;
    if (run.status === 'cancelled') metadata.cancelled = true;
    if (run.status === 'indeterminate') {
      // Not a clean failure: the harness may still be running. Flag it (with the
      // idempotency key) so the ledger/operator reconciles or cancels rather
      // than retrying blindly. Reported as failed so no downstream treats it as
      // a success — but marked distinct.
      metadata.indeterminate = true;
      metadata.reconciliationRequired = true;
      if (request.requestId !== undefined) metadata.idempotencyKey = request.requestId;
    }

    const cost = { units: run.usage?.units ?? 0, ...(run.usage?.tokens !== undefined ? { tokens: run.usage.tokens } : {}) };

    if (run.status === 'succeeded') {
      return finish({
        status: 'succeeded',
        executor: `${this.name}:${run.harnessId}`,
        ...(run.model !== undefined ? { model: run.model } : {}),
        ...(run.output !== undefined ? { output: run.output } : {}),
        cost,
        metadata,
      });
    }

    const defaultCode =
      run.status === 'cancelled'
        ? 'HARNESS_CANCELLED'
        : run.status === 'indeterminate'
          ? 'HARNESS_INDETERMINATE'
          : 'HARNESS_FAILED';
    return finish({
      status: 'failed',
      executor: `${this.name}:${run.harnessId}`,
      ...(run.model !== undefined ? { model: run.model } : {}),
      error: {
        code: run.error?.code ?? defaultCode,
        message: run.error?.message ?? run.status,
        // A generic retry flag cannot guarantee same-key reconciliation.
        // Unknown completion requires explicit reconciliation, not automatic retry.
        retryable: run.status === 'indeterminate' ? false : (run.error?.retryable ?? false),
      },
      cost,
      metadata,
    });
  }
}

/**
 * Only claim a command that EXPLICITLY targets a harness via
 * `metadata.harnessId`. We deliberately do NOT fall back to `toolId`: this
 * adapter would otherwise claim any `tool_*` command, and since the
 * ExecutionRegistry takes the first matching adapter and never retries, that
 * would hijack unrelated tool work. Override `resolveHarnessId` to route by
 * capability/risk/experiment (still not authority).
 */
function defaultResolveHarnessId(request: ExecutionRequest): HarnessId | undefined {
  const fromMeta = request.command.metadata['harnessId'];
  return typeof fromMeta === 'string' && fromMeta.length > 0 ? fromMeta : undefined;
}

/** The authorized actor's cost ceiling (agents only), else undefined. */
function actorCostBudget(command: Command): number | undefined {
  const actor = command.actor;
  if (actor.actorType !== 'agent') return undefined;
  return typeof actor.costBudget === 'number' && Number.isFinite(actor.costBudget)
    ? actor.costBudget
    : undefined;
}

/**
 * The budget to dispatch: never above the authorized `ceiling`, defaulting to
 * the ceiling when the request omits one. With no ceiling, the requested value
 * (if any) is used as-is.
 */
function effectiveBudget(requested: number | undefined, ceiling: number | undefined): number | undefined {
  if (ceiling === undefined) return requested;
  return requested === undefined ? ceiling : Math.min(requested, ceiling);
}

/**
 * The goal handed to the harness. An explicit `payload.goal` wins. Otherwise
 * the handoff `need` is the instruction. Facts stay on the work item; the
 * seam carries `contextReference` (`handoff:<id>`) and artifact `fileRefs`.
 */
function harnessInput(
  command: Command,
  handoff: ReturnType<typeof handoffFrom>,
): string {
  const goal = command.payload['goal'];
  if (typeof goal === 'string' && goal.length > 0) return goal;
  if (handoff) return handoff.need;
  return command.name;
}

/** The AgentHandoff on the command, when the payload carries a valid one. */
function handoffFrom(command: Command) {
  const parsed = AgentHandoff.safeParse(command.payload['handoff']);
  return parsed.success ? parsed.data : undefined;
}

/** A non-empty string metadata field, else undefined. */
function stringMeta(command: Command, key: string): string | undefined {
  const value = command.metadata[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** A finite numeric metadata field, else undefined. */
function numberMeta(command: Command, key: string): number | undefined {
  const value = command.metadata[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
