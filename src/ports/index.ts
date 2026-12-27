/**
 * Ports barrel.
 *
 * Ports are the seam between AION Core and external infrastructure. Core defines
 * the interfaces it needs; concrete, durable implementations are supplied
 * externally (future aion-data / aion-infra). This is how Core stays independent
 * of any concrete database, broker, or observability vendor.
 */
export type { MissionRepository } from './mission-repository.js';
export type { WorkflowRepository } from './workflow-repository.js';
export type { RunRepository } from './run-repository.js';
export type { EventSink } from './event-sink.js';
export type { ApprovalStore } from './approval-store.js';
export type {
  EnvelopeSigner,
  EnvelopeVerifier,
  EnvelopeNonceStore,
} from './envelope-crypto.js';
export type { SecretBroker } from './secret-broker.js';
export type { TelemetrySink } from './telemetry-sink.js';
export type { FeatureGate, FeatureGateContext } from './feature-gate.js';
export type {
  HarnessExecutionProvider,
  HarnessDescriptor,
  HarnessEnvRef,
  HarnessRunRequest,
  HarnessRunResult,
  HarnessUsage,
  HarnessId,
} from './harness-execution-provider.js';
