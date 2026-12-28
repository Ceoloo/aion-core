import type { Command } from '../contracts/command.js';

/** Why work may no longer start. `reason` is shown to callers: keep it plain. */
export interface DispatchRefusal {
  code: string;
  reason: string;
}

/**
 * DispatchGuard port.
 *
 * A command carries a snapshot of its actor and of any autonomy grant, taken
 * when it was submitted. Work can start much later (after a human gate, or as
 * the next step of a mission), so the host answers here, from its current
 * records, whether that authority still stands.
 *
 * The orchestrator asks before it opens a human gate, when a human approves, and
 * again right before every dispatch. Unlike a FeatureGate this fails closed: a check that throws means
 * the work does not start.
 */
export interface DispatchGuard {
  /** `gated`: a human decides this run, so it does not rest on an autonomy grant. */
  check(
    command: Command,
    context: { gated: boolean },
  ): Promise<DispatchRefusal | undefined>;
}
