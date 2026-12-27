import { describe, it, expect } from 'vitest';
import {
  InMemoryModelProvider,
  InMemoryTelemetrySink,
  MODEL_OPERATIONS,
  ManualClock,
  TelemetryRecord,
  ValidationError,
  capability,
  dispatchModelGenerate,
  newActorId,
  newCorrelationId,
  systemClock,
  type ModelBackend,
  type ModelDispatchDeps,
  type ModelGenerateRequest,
  type ModelProvider,
  type ModelProviderReply,
  type ModelStreamEvent,
} from '../../src/index.js';

const CAP = capability('reason.context');
const actorId = newActorId();
const principal = { tenantId: 'tenant-a', actorId };
const PROMPT = 'PROMPT-customer-objection';
const SYSTEM = 'SYSTEM-internal-runbook';

const row = (
  backendId: string,
  backendKind: ModelBackend['backendKind'],
  providerName = 'local',
): ModelBackend => ({
  backendId,
  backendKind,
  providerName,
  model: 'm',
  capabilities: [CAP],
  tenantIds: ['tenant-a'],
  enabled: true,
  maxInputTokens: 8000,
  maxOutputTokens: 2000,
  operations: [...MODEL_OPERATIONS],
  pricing: { inputUnitsPer1k: 1, outputUnitsPer1k: 1 },
  typicalLatencyMs: 10,
});
const REGISTRY = [
  row('local-1', 'local'),
  row('private-1', 'aion_private'),
  row('public-1', 'public_frontier', 'public-gateway'),
];
const POLICY = {
  policyVersion: 'route-v1',
  tenantId: 'tenant-a',
  approvedScrubProfiles: ['scrub-v1'],
  allowPublicFallback: true,
  rules: [{ capability: CAP, maxCostUnits: 100, publicProviders: ['public-gateway'] }],
};
const DOWN = { ok: false, errorCode: 'provider_unavailable', costUnits: null } as const;

const request = (patch: Partial<ModelGenerateRequest> = {}): ModelGenerateRequest => ({
  traceId: newCorrelationId(),
  tenantId: 'tenant-a',
  actorId,
  capability: CAP,
  operation: 'generate',
  history: [],
  inferenceClass: 'proprietary',
  contextTenantIds: [],
  inputTokens: 1000,
  maxTokens: 1000,
  budgetUnits: 10,
  deadlineAt: '2026-01-01T00:01:00.000Z',
  system: SYSTEM,
  user: PROMPT,
  ...patch,
});
const CLEARED = {
  inferenceClass: 'non_proprietary',
  scrubProfile: 'scrub-v1',
  proprietaryContextAttached: false,
} as const;

function setup(patch: Partial<ModelDispatchDeps> = {}) {
  const telemetry = new InMemoryTelemetrySink();
  const deps: ModelDispatchDeps = {
    loadPolicy: async () => POLICY,
    loadRegistry: async () => REGISTRY,
    providers: [],
    telemetry,
    clock: new ManualClock('2026-01-01T00:00:00.000Z'),
    ...patch,
  };
  return { deps, telemetry };
}
const fake = (
  backendId: string,
  backendKind: ModelBackend['backendKind'],
  extra: Partial<ConstructorParameters<typeof InMemoryModelProvider>[0]> = {},
) => new InMemoryModelProvider({ backendId, backendKind, ...extra });

describe('dispatchModelGenerate', () => {
  it('answers from the local backend and records a decision with no text in it', async () => {
    const local = fake('local-1', 'local');
    const { deps, telemetry } = setup({ providers: [local] });
    const result = await dispatchModelGenerate(request(), principal, deps);

    expect(result).toMatchObject({ ok: true, text: 'answer from local-1', errorCode: null });
    expect(local.calls[0]).toMatchObject({ system: SYSTEM, user: PROMPT, costCeilingUnits: 10 });
    expect(telemetry.all().map((r) => r.operation)).toEqual(['model.route', 'model.generate']);
    for (const r of telemetry.all()) expect(() => TelemetryRecord.parse(r)).not.toThrow();
    const trace = JSON.stringify([telemetry.all(), result.route]);
    expect(trace).toContain(result.route.decisionId);
    for (const text of [PROMPT, SYSTEM, result.text]) expect(trace).not.toContain(text);
  });

  it('fails closed when every private backend is down: nothing reaches the public one', async () => {
    const local = fake('local-1', 'local', { throws: new Error(`bad input: ${PROMPT}`) });
    const priv = fake('private-1', 'aion_private', { reply: DOWN });
    const pub = fake('public-1', 'public_frontier');
    const { deps, telemetry } = setup({ providers: [local, priv, pub] });
    const result = await dispatchModelGenerate(request(), principal, deps);

    expect([local.calls.length, priv.calls.length, pub.calls.length]).toEqual([1, 1, 0]);
    expect(result).toMatchObject({ ok: false, text: '', errorCode: 'provider_unavailable' });
    expect(result.route.denyReason).toBe('fallback_exhausted');
    expect(telemetry.all().map((r) => `${r.operation} ${r.status}`)).toEqual([
      'model.route ok',
      'model.generate failed',
      'model.route ok',
      'model.generate failed',
      'model.route denied',
    ]);
    // The upstream error quoted the prompt. It must not surface.
    expect(JSON.stringify([result, telemetry.all()])).not.toContain(PROMPT);
  });

  it('sends cleared content to the public backend when policy allows the fallback', async () => {
    const pub = fake('public-1', 'public_frontier');
    const { deps } = setup({ providers: [pub] });
    const result = await dispatchModelGenerate(request(CLEARED), principal, deps);
    expect(result.ok).toBe(true);
    expect(pub.calls).toHaveLength(1);
  });

  it('catches a public adapter registered as local before sending any text', async () => {
    const disguised = fake('local-1', 'public_frontier');
    const { deps } = setup({ providers: [disguised] });
    const result = await dispatchModelGenerate(request(), principal, deps);
    expect(result.errorCode).toBe('backend_mismatch');
    expect(disguised.calls).toHaveLength(0);
  });

  it.each(['loadPolicy', 'loadRegistry'] as const)('denies when %s fails', async (name) => {
    const local = fake('local-1', 'local');
    const { deps } = setup({
      providers: [local],
      [name]: async () => {
        throw new Error('outage');
      },
    });
    const result = await dispatchModelGenerate(request(), principal, deps);
    expect(result).toMatchObject({ ok: false, errorCode: 'route_denied' });
    expect(local.calls).toHaveLength(0);
  });

  it('applies a policy outage that starts between attempts', async () => {
    let loads = 0;
    const priv = fake('private-1', 'aion_private');
    const { deps } = setup({
      providers: [fake('local-1', 'local', { reply: DOWN }), priv],
      loadPolicy: async () => (loads++ === 0 ? POLICY : null),
    });
    const result = await dispatchModelGenerate(request(), principal, deps);
    expect(result.route.denyReason).toBe('policy_unavailable');
    expect(priv.calls).toHaveLength(0);
  });

  it('calls no provider when the decision cannot be recorded', async () => {
    const local = fake('local-1', 'local');
    const { deps } = setup({
      providers: [local],
      telemetry: {
        record: async () => {
          throw new Error('sink down');
        },
      },
    });
    await expect(dispatchModelGenerate(request(), principal, deps)).rejects.toThrow('sink down');
    expect(local.calls).toHaveLength(0);
  });

  it('counts a failed attempt against the budget', async () => {
    const priv = fake('private-1', 'aion_private');
    const { deps } = setup({ providers: [fake('local-1', 'local', { reply: DOWN }), priv] });
    // Each attempt is estimated at 2 units, so 3 pays for one attempt only.
    const result = await dispatchModelGenerate(request({ budgetUnits: 3 }), principal, deps);
    expect(result.route.denyReason).toBe('budget_exceeded');
    expect(priv.calls).toHaveLength(0);
  });

  it('withholds an answer that cost more than its ceiling', async () => {
    const reply = { ok: true, text: 'x', tokensIn: 1, tokensOut: 1, costUnits: 11 } as const;
    const { deps } = setup({ providers: [fake('local-1', 'local', { reply })] });
    const result = await dispatchModelGenerate(request(), principal, deps);
    expect(result).toMatchObject({
      ok: false,
      text: '',
      cost: { units: 11, status: 'verified' },
      errorCode: 'cost_ceiling_exceeded',
    });
  });

  it('treats a malformed reply as a failure, with no refund and no upstream text', async () => {
    const bad = { ok: false, errorCode: PROMPT, costUnits: -100 };
    const local: ModelProvider = {
      backendId: 'local-1',
      backendKind: 'local',
      generate: async () => bad as never,
    };
    const { deps } = setup({ providers: [local] });
    const result = await dispatchModelGenerate(request({ budgetUnits: 3 }), principal, deps);
    expect(result).toMatchObject({ errorCode: 'invalid_response' });
    expect(result.route.denyReason).toBe('budget_exceeded');
    expect(JSON.stringify(result)).not.toContain(PROMPT);
  });

  it('does not let another tenant use the route', async () => {
    const local = fake('local-1', 'local');
    const { deps } = setup({ providers: [local] });
    const outsider = { tenantId: 'tenant-b', actorId };
    const result = await dispatchModelGenerate(request(), outsider, deps);
    expect(result.route.denyReason).toBe('cross_tenant');
    expect(local.calls).toHaveLength(0);
  });
});

describe('in-memory public provider', () => {
  it('refuses proprietary content even when called directly', async () => {
    const pub = fake('public-1', 'public_frontier');
    const reply = await pub.generate({ inferenceClass: 'proprietary' } as never);
    expect(reply).toMatchObject({ ok: false, errorCode: 'provider_refused' });
  });
});

describe('cost', () => {
  const ok = (costUnits: number | null): ModelProviderReply => ({
    ok: true,
    text: 'x',
    tokensIn: 5,
    tokensOut: 7,
    costUnits,
  });

  it('is verified only when reported by a priced backend', async () => {
    const run = async (costUnits: number | null, pricing: ModelBackend['pricing']) => {
      const { deps, telemetry } = setup({
        providers: [fake('local-1', 'local', { reply: ok(costUnits) })],
        loadRegistry: async () => [{ ...row('local-1', 'local'), pricing }],
        loadPolicy: async () => ({
          ...POLICY,
          rules: [{ capability: CAP, maxCostUnits: 100, allowUnpriced: true }],
        }),
      });
      const { cost } = await dispatchModelGenerate(request(), principal, deps);
      return { cost, record: telemetry.all().at(-1)! };
    };
    const price = { inputUnitsPer1k: 1, outputUnitsPer1k: 1 };

    const verified = await run(1.5, price);
    expect(verified.cost).toEqual({ units: 1.5, status: 'verified' });
    expect(verified.record).toMatchObject({ cost: 1.5, tokenUsage: 12 });

    expect((await run(null, price)).cost).toEqual({ units: 2, status: 'unverified' });
    expect((await run(1.5, null)).cost).toEqual({ units: 1.5, status: 'unverified' });
    const unknown = await run(null, null);
    expect(unknown.cost).toEqual({ units: null, status: 'unverified' });
    expect(unknown.record).not.toHaveProperty('cost');
  });

  it('adds up every attempt, and one unverified attempt makes the total unverified', async () => {
    const { deps } = setup({
      providers: [
        fake('local-1', 'local', { reply: DOWN }),
        fake('private-1', 'aion_private', { reply: ok(1) }),
      ],
    });
    const result = await dispatchModelGenerate(request(), principal, deps);
    expect(result).toMatchObject({ ok: true, cost: { units: 3, status: 'unverified' } });
  });
});

describe('structured output and tool calls', () => {
  const outputSchema = { type: 'object' };
  const tools = [{ name: 'lookup', description: 'd', inputSchema: { type: 'object' } }];
  const isObject = (_schema: unknown, v: unknown) => typeof v === 'object' && v !== null;
  const run = async (
    patch: Partial<ModelGenerateRequest>,
    reply: Record<string, unknown>,
    matchesSchema: ModelDispatchDeps['matchesSchema'] = isObject,
  ) => {
    const base = { ok: true, text: '', tokensIn: 1, tokensOut: 1, costUnits: 0 };
    const local = fake('local-1', 'local', { reply: { ...base, ...reply } as ModelProviderReply });
    const { deps } = setup({
      providers: [local],
      matchesSchema,
      loadRegistry: async () => [row('local-1', 'local')],
    });
    return dispatchModelGenerate(request(patch), principal, deps);
  };

  it('returns a value that passes the schema and refuses one that does not', async () => {
    const asked = { operation: 'structured_output', outputSchema } as const;
    expect(await run(asked, { structured: { a: 1 } })).toMatchObject({
      ok: true,
      structured: { a: 1 },
    });
    for (const reply of [{ structured: 'no' }, {}]) {
      expect(await run(asked, reply)).toMatchObject({ ok: false, errorCode: 'invalid_response' });
    }
    const broken = () => {
      throw new Error('schema engine down');
    };
    expect((await run(asked, { structured: {} }, broken)).ok).toBe(false);
  });

  it('returns only calls to offered tools', async () => {
    const asked = { operation: 'tool_call', tools } as const;
    const call = { name: 'lookup', arguments: { id: 1 } };
    expect((await run(asked, { toolCalls: [call] })).toolCalls).toEqual([call]);
    const rogue = await run(asked, { toolCalls: [{ name: 'delete_all', arguments: {} }] });
    expect(rogue).toMatchObject({ ok: false, toolCalls: [], errorCode: 'invalid_response' });
    // A plain question offered no tools at all.
    expect((await run({}, { toolCalls: [call] })).ok).toBe(false);
  });

  it('refuses when no schema check is supplied, or the parts do not match', async () => {
    const { deps } = setup();
    const send = (patch: Partial<ModelGenerateRequest>) =>
      dispatchModelGenerate(request(patch), principal, deps);
    await expect(send({ operation: 'structured_output', outputSchema })).rejects.toThrow(
      ValidationError,
    );
    await expect(send({ operation: 'tool_call' })).rejects.toThrow(ValidationError);
    await expect(send({ tools })).rejects.toThrow(ValidationError);
  });
});

describe('stream', () => {
  const good = { ok: true, text: 'ab', tokensIn: 1, tokensOut: 1, costUnits: 0 } as const;
  const streaming = (events: ModelStreamEvent[]): ModelProvider => ({
    backendId: 'local-1',
    backendKind: 'local',
    generate: async () => good,
    async *stream() {
      yield* events;
    },
  });
  const run = async (local: ModelProvider, patch: Partial<ModelGenerateRequest> = {}) => {
    const seen: string[] = [];
    const priv = fake('private-1', 'aion_private');
    const { deps } = setup({
      providers: [local, priv],
      onDelta: (t) => void seen.push(t),
      clock: systemClock,
    });
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    const result = await dispatchModelGenerate(
      request({ operation: 'stream', deadlineAt, ...patch }),
      principal,
      deps,
    );
    return { result, seen, fellBack: priv.calls.length > 0 };
  };

  it('passes text on as it arrives and returns the whole', async () => {
    const { result, seen } = await run(fake('local-1', 'local', { reply: good }));
    expect(seen).toEqual(['a', 'b']);
    expect(result).toMatchObject({ ok: true, text: 'ab' });
  });

  it('falls back only while nothing has been shown', async () => {
    expect((await run(streaming([{ type: 'done', reply: DOWN }]))).fellBack).toBe(true);
    const late = await run(
      streaming([
        { type: 'delta', text: 'a' },
        { type: 'done', reply: DOWN },
      ]),
    );
    expect(late).toMatchObject({ fellBack: false, result: { ok: false, text: '' } });
  });

  it('rejects a stream with no end, or whose end differs from what was shown', async () => {
    const delta = { type: 'delta', text: 'a' } as const;
    for (const events of [[delta], [delta, { type: 'done', reply: good } as const]]) {
      expect((await run(streaming(events))).result.errorCode).toBe('invalid_response');
    }
  });

  it('stops a backend that hangs at the deadline, and tells it so', async () => {
    let signal: AbortSignal | undefined;
    const hung: ModelProvider = {
      backendId: 'local-1',
      backendKind: 'local',
      generate: (call) => {
        signal = call.signal;
        return new Promise(() => {});
      },
    };
    const { result } = await run(hung, {
      operation: 'generate',
      deadlineAt: new Date(Date.now() + 50).toISOString(),
    });
    expect(signal?.aborted).toBe(true);
    expect(result).toMatchObject({ ok: false, errorCode: 'timeout' });
    expect(result.route.denyReason).toBe('deadline_exceeded');
  });
});
