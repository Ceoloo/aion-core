import type { CorrelationId, RouteDecisionId } from '../contracts/identifiers.js';
import type {
  InferenceClass,
  ModelOperation,
  ModelProviderReply,
  ModelRole,
  ModelStreamEvent,
  ModelToolDefinition,
  ModelTurn,
  RunnableBackendKind,
} from '../contracts/model-routing.js';

/**
 * ModelProvider port (ADR-017).
 *
 * One backend that can answer a `model.generate@1` call. Core ships only an
 * in-memory fake. Real clients live outside Core, and what each must do is in
 * docs/model-routing.md.
 *
 *  - **Not authority.** It is called only after a route decision allowed it.
 *  - **Says what it is.** `backendKind` is fixed by the adapter's own code, so a
 *    registry row that calls a public service "local" is caught before any text
 *    is sent.
 *  - **Honours the limits it is given**: deadline, output tokens, cost ceiling.
 *    It stops when `signal` aborts.
 *  - **Reports usage and cost, or null.** Never a guess. A figure in the
 *    vendor's own currency is not a Core unit: convert it or report null.
 *  - **Never retries elsewhere.** A fallback needs a new route decision.
 */
export interface ModelProvider {
  readonly backendId: string;
  readonly backendKind: RunnableBackendKind;
  /** Serves `generate`, `structured_output` and `tool_call`. */
  generate(call: ModelProviderCall): Promise<ModelProviderReply>;
  /** Serves `stream`. The final reply repeats the whole text. */
  stream?(call: ModelProviderCall): AsyncIterable<ModelStreamEvent>;
}

export interface ModelProviderCall {
  decisionId: RouteDecisionId;
  traceId: CorrelationId;
  tenantId: string;
  /** A public adapter must refuse anything but `non_proprietary`. */
  inferenceClass: InferenceClass;
  operation: ModelOperation;
  modelRole?: ModelRole | undefined;
  model: string;
  system: string;
  history: readonly ModelTurn[];
  user: string;
  outputSchema?: Record<string, unknown> | undefined;
  tools?: readonly ModelToolDefinition[] | undefined;
  maxTokens: number;
  costCeilingUnits: number;
  deadlineAt: string;
  signal: AbortSignal;
}
