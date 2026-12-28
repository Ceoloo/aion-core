import { describe, it, expect } from 'vitest';
import {
  ApprovalGate,
  InMemoryApprovalStore,
  PolicyEngine,
  Command,
  capability,
  createAgentActor,
  createHumanActor,
  ManualClock,
  PermissionDeniedError,
  InvalidStateTransitionError,
  NotFoundError,
  newRequestId,
  newCommandId,
  newRunId,
  newActorId,
} from '../../src/index.js';

const clock = new ManualClock();

function highRiskCommand() {
  const actor = createAgentActor({
    name: 'Deployer',
    purpose: 'deploy',
    owner: 'o',
    permissions: [capability('deployment.execute')],
    maxRiskLevel: 'R3',
  });
  const command = Command.parse({
    commandId: newCommandId(),
    requestId: newRequestId(),
    name: 'DeployApplication',
    actor,
    capability: capability('deployment.execute'),
    createdAt: clock.isoNow(),
  });
  const decision = new PolicyEngine(
    { risk: { capabilityRisk: { 'deployment.execute': 'R3' } } },
    { clock },
  ).evaluate(command);
  return { actor, command, decision };
}

describe('ApprovalGate', () => {
  it('creates a pending request carrying the command and risk', async () => {
    const gate = new ApprovalGate(new InMemoryApprovalStore(), clock);
    const { command, decision } = highRiskCommand();
    const runId = newRunId();
    const req = await gate.request(command, runId, decision);
    expect(req.status).toBe('pending');
    expect(req.runId).toBe(runId);
    expect(req.riskLevel).toBe('R3');
    expect(req.command.commandId).toBe(command.commandId);
  });

  it('grants a pending gate by a different human', async () => {
    const gate = new ApprovalGate(new InMemoryApprovalStore(), clock);
    const { command, decision } = highRiskCommand();
    const req = await gate.request(command, newRunId(), decision);
    const approver = createHumanActor({ name: 'Boss', maxRiskLevel: 'R3' });
    const decided = await gate.decide({
      approvalId: req.approvalId,
      approve: true,
      decidedBy: approver.actorId,
    });
    expect(decided.status).toBe('granted');
    expect(decided.decidedBy).toBe(approver.actorId);
  });

  it('refuses to let a worker approve its own gate', async () => {
    const gate = new ApprovalGate(new InMemoryApprovalStore(), clock);
    const { command, decision } = highRiskCommand();
    const req = await gate.request(command, newRunId(), decision);
    await expect(
      gate.decide({
        approvalId: req.approvalId,
        approve: true,
        decidedBy: command.actor.actorId, // same identity as the worker
      }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it('rejects a second decision on an already-decided gate', async () => {
    const gate = new ApprovalGate(new InMemoryApprovalStore(), clock);
    const { command, decision } = highRiskCommand();
    const req = await gate.request(command, newRunId(), decision);
    await gate.decide({
      approvalId: req.approvalId,
      approve: false,
      decidedBy: newActorId(),
    });
    await expect(
      gate.decide({
        approvalId: req.approvalId,
        approve: true,
        decidedBy: newActorId(),
      }),
    ).rejects.toBeInstanceOf(InvalidStateTransitionError);
  });

  it('throws NotFoundError for an unknown gate', async () => {
    const gate = new ApprovalGate(new InMemoryApprovalStore(), clock);
    await expect(
      gate.decide({
        approvalId: 'apr_missing' as never,
        approve: true,
        decidedBy: newActorId(),
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('lets exactly one of many concurrent decisions win', async () => {
    const gate = new ApprovalGate(new InMemoryApprovalStore(), clock);
    const { command, decision } = highRiskCommand();
    const req = await gate.request(command, newRunId(), decision);
    const settled = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        gate.decide({
          approvalId: req.approvalId,
          approve: i % 2 === 0,
          decidedBy: newActorId(),
        }),
      ),
    );
    const won = settled.filter((s) => s.status === 'fulfilled');
    expect(won).toHaveLength(1);
    for (const s of settled) {
      if (s.status === 'rejected') {
        expect(s.reason).toBeInstanceOf(InvalidStateTransitionError);
      }
    }
    expect(await gate.get(req.approvalId)).toEqual(
      (won[0] as PromiseFulfilledResult<unknown>).value,
    );
  });

  it('consumes a granted approval once, also concurrently', async () => {
    const gate = new ApprovalGate(new InMemoryApprovalStore(), clock);
    const { command, decision } = highRiskCommand();
    const req = await gate.request(command, newRunId(), decision);
    await gate.decide({ approvalId: req.approvalId, approve: true, decidedBy: newActorId() });
    const settled = await Promise.allSettled(
      Array.from({ length: 5 }, () => gate.consume(req.approvalId)),
    );
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect((await gate.get(req.approvalId))?.consumedAt).toBeDefined();
  });

  it('gives new requests the configured lifetime, unless one is supplied', async () => {
    const c = new ManualClock();
    const gate = new ApprovalGate(new InMemoryApprovalStore(), c, { defaultTtlMs: 60_000 });
    const { command, decision } = highRiskCommand();
    const req = await gate.request(command, newRunId(), decision);
    expect(Date.parse(req.expiresAt!) - Date.parse(req.requestedAt)).toBe(60_000);
    const own = new Date(c.now().getTime() + 5_000).toISOString();
    const explicit = await gate.request(command, newRunId(), decision, { expiresAt: own });
    expect(explicit.expiresAt).toBe(own);
    const none = await new ApprovalGate(new InMemoryApprovalStore(), c).request(
      command,
      newRunId(),
      decision,
    );
    expect(none.expiresAt).toBeUndefined();
  });

  it('refuses to grant an expired request but still lets a human reject it', async () => {
    const c = new ManualClock();
    const gate = new ApprovalGate(new InMemoryApprovalStore(), c, { defaultTtlMs: 60_000 });
    const { command, decision } = highRiskCommand();
    const req = await gate.request(command, newRunId(), decision);
    c.advance(60_000);
    await expect(
      gate.decide({ approvalId: req.approvalId, approve: true, decidedBy: newActorId() }),
    ).rejects.toBeInstanceOf(InvalidStateTransitionError);
    expect((await gate.get(req.approvalId))?.status).toBe('pending');
    const rejected = await gate.decide({
      approvalId: req.approvalId,
      approve: false,
      decidedBy: newActorId(),
    });
    expect(rejected.status).toBe('rejected');
  });

  it('refuses to use a grant that expired after the decision', async () => {
    const c = new ManualClock();
    const gate = new ApprovalGate(new InMemoryApprovalStore(), c, { defaultTtlMs: 60_000 });
    const { command, decision } = highRiskCommand();
    const req = await gate.request(command, newRunId(), decision);
    await gate.decide({ approvalId: req.approvalId, approve: true, decidedBy: newActorId() });
    c.advance(60_000);
    await expect(gate.consume(req.approvalId)).rejects.toBeInstanceOf(InvalidStateTransitionError);
  });

  it.each([
    ['missing, on a gate with a lifetime', undefined, { defaultTtlMs: 60_000 }, 'refused'],
    ['missing, on a gate without one', undefined, {}, 'granted'],
    ['unreadable', 'not a date', { defaultTtlMs: 60_000 }, 'refused'],
    ['unreadable, on a gate without a lifetime', 'not a date', {}, 'refused'],
  ])('handles a stored row whose expiry is %s', async (_name, expiresAt, options, outcome) => {
    const store = new InMemoryApprovalStore();
    const gate = new ApprovalGate(store, clock, options);
    const { command, decision } = highRiskCommand();
    const req = await gate.request(command, newRunId(), decision);
    const { expiresAt: _dropped, ...old } = req;
    await store.save({ ...old, ...(expiresAt ? { expiresAt } : {}) });
    const attempt = gate.decide({
      approvalId: req.approvalId,
      approve: true,
      decidedBy: newActorId(),
    });
    if (outcome === 'granted') {
      expect((await attempt).status).toBe('granted');
      return;
    }
    await expect(attempt).rejects.toBeInstanceOf(InvalidStateTransitionError);
    const rejected = await gate.decide({
      approvalId: req.approvalId,
      approve: false,
      decidedBy: newActorId(),
    });
    expect(rejected.status).toBe('rejected');
  });

  it('refuses to use a stored grant without an expiry when the gate sets a lifetime', async () => {
    const store = new InMemoryApprovalStore();
    const { command, decision } = highRiskCommand();
    const old = new ApprovalGate(store, clock);
    const req = await old.request(command, newRunId(), decision);
    await old.decide({ approvalId: req.approvalId, approve: true, decidedBy: newActorId() });
    const gate = new ApprovalGate(store, clock, { defaultTtlMs: 60_000 });
    await expect(gate.consume(req.approvalId)).rejects.toBeInstanceOf(InvalidStateTransitionError);
  });
});
