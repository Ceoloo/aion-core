import { describe, it, expect } from 'vitest';
import {
  createInMemoryControlPlane,
  createAgentActor,
  createHumanActor,
  createMission,
  createWorkflow,
  capability,
  ManualClock,
  type Command,
  type DispatchGuard,
  type DispatchRefusal,
  type ExecutionAdapter,
  type ExecutionRequest,
  type ExecutionResult,
} from '../../src/index.js';

const DEPLOY = capability('deployment.execute');
const READ = capability('deployment.read');

class SpyAdapter implements ExecutionAdapter {
  readonly name = 'spy';
  calls = 0;
  canHandle(): boolean {
    return true;
  }
  async execute(_request: ExecutionRequest): Promise<ExecutionResult> {
    this.calls += 1;
    const now = new Date().toISOString();
    return {
      status: 'succeeded',
      executor: this.name,
      startedAt: now,
      completedAt: now,
      durationMs: 0,
      cost: { units: 0 },
      metadata: {},
    };
  }
}

const REFUSED: DispatchRefusal = { code: 'agent_revoked', reason: 'agent is revoked' };

/** Answers from a script, one entry per check; the last entry repeats. */
class ScriptedGuard implements DispatchGuard {
  readonly seen: { command: Command; gated: boolean }[] = [];
  constructor(private readonly script: (DispatchRefusal | undefined | Error)[]) {}
  async check(command: Command, context: { gated: boolean }) {
    this.seen.push({ command, gated: context.gated });
    const next = this.script[Math.min(this.seen.length, this.script.length) - 1];
    if (next instanceof Error) throw next;
    return next;
  }
}

function plane(guard?: DispatchGuard) {
  const adapter = new SpyAdapter();
  const p = createInMemoryControlPlane({
    clock: new ManualClock(),
    policy: { risk: { capabilityRisk: { 'deployment.execute': 'R3', 'deployment.read': 'R1' } } },
    adapters: [adapter],
    ...(guard ? { dispatchGuard: guard } : {}),
  });
  const agent = createAgentActor({
    name: 'Deployer',
    purpose: 'deploy',
    owner: 'platform',
    permissions: [DEPLOY, READ],
    maxRiskLevel: 'R3',
  });
  const approver = createHumanActor({ name: 'Boss', maxRiskLevel: 'R3' });
  const park = () => p.orchestrator.submit({ name: 'Deploy', actor: agent, capability: DEPLOY });
  const approve = (approvalId: string, yes = true) =>
    p.orchestrator.resume({
      approvalId: approvalId as never,
      approve: yes,
      decidedBy: approver.actorId,
    });
  return { p, adapter, agent, park, approve };
}

describe('dispatch guard and approval use', () => {
  it('runs once and marks the approval consumed', async () => {
    const guard = new ScriptedGuard([undefined]);
    const { p, adapter, park, approve } = plane(guard);
    const pending = await park();
    expect(guard.seen).toHaveLength(1);
    const done = await approve(pending.approval!.approvalId);
    expect(done.status).toBe('completed');
    expect(adapter.calls).toBe(1);
    expect(guard.seen.map((s) => s.gated)).toEqual([true, true, true]);
    expect((await p.approvalGate.get(pending.approval!.approvalId))?.consumedAt).toBeDefined();
  });

  it('dispatches once under ten concurrent approvals', async () => {
    const { adapter, park, approve } = plane();
    const id = (await park()).approval!.approvalId;
    const settled = await Promise.allSettled(Array.from({ length: 10 }, () => approve(id)));
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect(adapter.calls).toBe(1);
  });

  it.each([
    ['at the decision', [undefined, REFUSED]],
    ['just before dispatch', [undefined, undefined, REFUSED]],
  ])('ends the run denied when refused %s', async (_when, script) => {
    const { p, adapter, park, approve } = plane(new ScriptedGuard(script));
    const id = (await park()).approval!.approvalId;
    const result = await approve(id);
    expect(result.status).toBe('denied');
    expect(result.refusal).toEqual(REFUSED);
    expect(result.decision.decision).toBe('DENY');
    expect((await p.orchestrator.getRun(result.run.runId))?.state).toBe('denied');
    expect(adapter.calls).toBe(0);
    expect((await p.approvalGate.get(id))?.consumedAt).toBeDefined();
    expect(p.eventSink.typeSequence()).not.toContain('execution.started');
    await expect(approve(id)).rejects.toThrow();
    expect(adapter.calls).toBe(0);
  });

  it('changes nothing when the check at the decision cannot be answered', async () => {
    const { p, adapter, park, approve } = plane(new ScriptedGuard([undefined, new Error('store down'), undefined]));
    const id = (await park()).approval!.approvalId;
    await expect(approve(id)).rejects.toThrow('store down');
    expect((await p.approvalGate.get(id))?.status).toBe('pending');
    expect((await approve(id)).status).toBe('completed');
    expect(adapter.calls).toBe(1);
  });

  it('does not dispatch when the last check cannot be answered', async () => {
    const { adapter, park, approve } = plane(new ScriptedGuard([undefined, undefined, new Error('store down')]));
    const result = await approve((await park()).approval!.approvalId);
    expect(result.status).toBe('denied');
    expect(result.refusal?.code).toBe('dispatch_check_failed');
    expect(result.refusal?.reason).not.toContain('store down');
    expect(adapter.calls).toBe(0);
  });

  it('does not consult the guard for a human rejection', async () => {
    const guard = new ScriptedGuard([undefined, REFUSED]);
    const { park, approve } = plane(guard);
    const result = await approve((await park()).approval!.approvalId, false);
    expect(result.status).toBe('denied');
    expect(result.refusal).toBeUndefined();
    expect(guard.seen).toHaveLength(1);
  });

  it('opens no gate for an actor that may no longer act', async () => {
    const { p, park } = plane(new ScriptedGuard([REFUSED]));
    const result = await park();
    expect(result.status).toBe('denied');
    expect(result.refusal).toEqual(REFUSED);
    expect(await p.approvalStore.list()).toHaveLength(0);
  });

  it('guards ungated work and stops a mission at the refused step', async () => {
    const guard = new ScriptedGuard([undefined, REFUSED]);
    const { p, adapter, agent } = plane(guard);
    const mission = createMission({ name: 'm', owner: 'o', objective: 'x' });
    const step = (name: string) => ({ name, capability: READ, riskLevel: 'R1' as const });
    const workflow = createWorkflow({ name: 'w', steps: [step('one'), step('two'), step('three')] });
    await p.missionRepository.save(mission);
    await p.workflowRepository.save(workflow);
    const result = await p.missionOrchestrator.run({
      missionId: mission.missionId,
      workflowId: workflow.workflowId,
      actor: agent,
    });
    expect(result.status).toBe('denied');
    expect(result.stoppedAtStep).toBe(1);
    expect(adapter.calls).toBe(1);
    expect(guard.seen.map((s) => s.gated)).toEqual([false, false]);
  });
});
