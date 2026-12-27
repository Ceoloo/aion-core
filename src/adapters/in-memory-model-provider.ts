import type { ModelProvider, ModelProviderCall } from '../ports/model-provider.js';
import type {
  ModelProviderReply,
  ModelStreamEvent,
  RunnableBackendKind,
} from '../contracts/model-routing.js';

/**
 * Deterministic {@link ModelProvider} for tests and local wiring. No network.
 *
 * `backendKind: 'local'` stands in for a self-hosted model and
 * `'public_frontier'` for a public gateway. The public one also refuses anything
 * that is not `non_proprietary`, as every real public adapter must.
 */
export interface InMemoryModelProviderConfig {
  backendId: string;
  backendKind: RunnableBackendKind;
  /** Reply to give. Default: a fixed success that does not echo the prompt. */
  reply?: ModelProviderReply;
  /** Throw this instead of replying. */
  throws?: Error;
}

export class InMemoryModelProvider implements ModelProvider {
  readonly backendId: string;
  readonly backendKind: RunnableBackendKind;
  /** Every call received, in order, including refused ones. */
  readonly calls: ModelProviderCall[] = [];

  constructor(private readonly config: InMemoryModelProviderConfig) {
    this.backendId = config.backendId;
    this.backendKind = config.backendKind;
  }

  async generate(call: ModelProviderCall): Promise<ModelProviderReply> {
    this.calls.push(call);
    if (this.backendKind === 'public_frontier' && call.inferenceClass !== 'non_proprietary') {
      return { ok: false, errorCode: 'provider_refused', costUnits: 0 };
    }
    if (this.config.throws) throw this.config.throws;
    return (
      this.config.reply ?? {
        ok: true,
        text: `answer from ${this.backendId}`,
        tokensIn: 1,
        tokensOut: 1,
        costUnits: 0,
      }
    );
  }

  /** The same reply in two pieces. A failure comes with no text before it. */
  async *stream(call: ModelProviderCall): AsyncIterable<ModelStreamEvent> {
    const reply = await this.generate(call);
    if (reply.ok) {
      const half = Math.ceil(reply.text.length / 2);
      yield { type: 'delta', text: reply.text.slice(0, half) };
      yield { type: 'delta', text: reply.text.slice(half) };
    }
    yield { type: 'done', reply };
  }
}
