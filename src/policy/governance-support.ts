import type { Clock } from '../observability/clock.js';
import type { KernelRequest } from '../contracts/policy-kernel.js';

/** Internal helpers for the Sentinel evaluators. Not part of the public API. */

/** Injected read. A throw or rejection means "unavailable" and is denied. */
export type GovernanceLookup<Key> = (key: Key) => unknown;

export type LookupResult = { ok: true; value: unknown } | { ok: false };

export async function safeLookup<Key>(
  lookup: GovernanceLookup<Key>,
  key: Key,
): Promise<LookupResult> {
  try {
    return { ok: true, value: await lookup(key) };
  } catch {
    return { ok: false };
  }
}

/** Epoch ms from the injected clock, or undefined when it is unusable. */
export function readClock(clock: Clock): number | undefined {
  try {
    const ms = clock.now().getTime();
    // Round-trip: also rejects instants an ISO timestamp cannot carry.
    return Date.parse(new Date(ms).toISOString()) === ms ? ms : undefined;
  } catch {
    return undefined;
  }
}

/**
 * start <= now < end. Written so an unparseable date (NaN) yields false, i.e.
 * the comparison itself fails closed.
 */
export function withinWindow(start: string, end: string, nowMs: number): boolean {
  return Date.parse(start) <= nowMs && nowMs < Date.parse(end);
}

export function isPositiveDuration(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms > 0;
}

export type RequestProblem =
  | 'stale_identity'
  | 'tenant_mismatch'
  | 'environment_mismatch';

/** Checks every evaluator repeats, so none relies on another having run. */
export function requestProblem(
  request: KernelRequest,
  nowMs: number,
): RequestProblem | undefined {
  const { actor } = request;
  if (!withinWindow(actor.verifiedAt, actor.expiresAt, nowMs)) {
    return 'stale_identity';
  }
  if (
    actor.tenantId !== request.tenantId ||
    request.resource.tenantId !== request.tenantId
  ) {
    return 'tenant_mismatch';
  }
  if (actor.environment !== request.environment) return 'environment_mismatch';
  return undefined;
}
